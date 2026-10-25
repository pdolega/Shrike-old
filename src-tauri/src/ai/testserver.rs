//! A local HTTP/1.1 server standing in for the Anthropic API in tests: answers each request with
//! the next scripted reply (across connections and keep-alive) and records what it received.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing, clippy::panic)]

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Notify;

use crate::sync::lock;

pub enum Reply {
    Status { status: u16, body: String, headers: Vec<(String, String)> },
    /// Read the request, then close without answering.
    Hangup,
    /// Read the request and never answer; [`Server::closed`] fires when the client closes.
    Never,
}

impl Reply {
    pub fn status(status: u16, body: &str) -> Reply {
        Reply::Status { status, body: body.into(), headers: Vec::new() }
    }

    pub fn with_header(mut self, name: &str, value: &str) -> Reply {
        if let Reply::Status { headers, .. } = &mut self {
            headers.push((name.into(), value.into()));
        }
        self
    }
}

#[derive(Clone, Debug)]
pub struct Recorded {
    pub method_path: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Recorded {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(n, _)| n.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

#[derive(Default)]
struct Shared {
    replies: Mutex<VecDeque<Reply>>,
    requests: Mutex<Vec<Recorded>>,
    received: Notify,
    closed: Notify,
}

pub struct Server {
    pub url: String,
    shared: Arc<Shared>,
}

pub async fn start(replies: Vec<Reply>) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let shared = Arc::new(Shared { replies: Mutex::new(replies.into()), ..Default::default() });
    let s = shared.clone();
    tokio::spawn(async move {
        while let Ok((conn, _)) = listener.accept().await {
            tokio::spawn(serve(conn, s.clone()));
        }
    });
    Server { url, shared }
}

impl Server {
    /// The `i`th request received (waits up to 5 s for it).
    pub async fn request(&self, i: usize) -> Recorded {
        let wait = async {
            loop {
                let notified = self.shared.received.notified();
                if let Some(r) = lock(&self.shared.requests).get(i) {
                    return r.clone();
                }
                notified.await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), wait).await.expect("request not received")
    }

    pub async fn count(&self) -> usize {
        lock(&self.shared.requests).len()
    }

    /// Resolves when a client closes a connection whose request got [`Reply::Never`].
    pub async fn closed(&self) {
        self.shared.closed.notified().await;
    }
}

async fn serve(mut conn: TcpStream, shared: Arc<Shared>) {
    let mut buf = Vec::new();
    loop {
        let Some(req) = read_request(&mut conn, &mut buf).await else { return };
        lock(&shared.requests).push(req);
        shared.received.notify_waiters();
        let reply = lock(&shared.replies).pop_front();
        match reply {
            Some(Reply::Status { status, body, headers }) => {
                let mut out = format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\n", body.len());
                for (n, v) in headers {
                    out.push_str(&format!("{n}: {v}\r\n"));
                }
                out.push_str("\r\n");
                out.push_str(&body);
                if conn.write_all(out.as_bytes()).await.is_err() {
                    return;
                }
            }
            Some(Reply::Never) => {
                // Wait for the client to give up: read returns 0 (or fails) once it closes.
                let mut sink = [0u8; 1024];
                while matches!(conn.read(&mut sink).await, Ok(n) if n > 0) {}
                shared.closed.notify_one();
                return;
            }
            Some(Reply::Hangup) | None => return,
        }
    }
}

async fn read_request(conn: &mut TcpStream, buf: &mut Vec<u8>) -> Option<Recorded> {
    let mut chunk = [0u8; 8192];
    let head_end = loop {
        if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break p;
        }
        let n = conn.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let mut lines = head.split("\r\n");
    let first = lines.next()?;
    let method_path = first.rsplit_once(' ').map_or(first, |(mp, _)| mp).to_owned();
    let headers: Vec<(String, String)> = lines.filter_map(|l| l.split_once(':')).map(|(n, v)| (n.trim().to_owned(), v.trim().to_owned())).collect();
    let len = headers.iter().find(|(n, _)| n.eq_ignore_ascii_case("content-length")).and_then(|(_, v)| v.parse::<usize>().ok()).unwrap_or(0);
    let start = head_end + 4;
    while buf.len() < start + len {
        let n = conn.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let body = buf[start..start + len].to_vec();
    buf.drain(..start + len);
    Some(Recorded { method_path, headers, body })
}
