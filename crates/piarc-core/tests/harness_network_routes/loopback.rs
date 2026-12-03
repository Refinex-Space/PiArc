//! Counted, loopback-only origin and proxy. The proxy never connects to client-supplied addresses.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

pub async fn head(socket: &mut TcpStream) -> String {
    let mut bytes = Vec::new();
    while !bytes.ends_with(b"\r\n\r\n") && bytes.len() < 8192 {
        match socket.read_u8().await {
            Ok(byte) => bytes.push(byte),
            Err(_) => break,
        }
    }
    String::from_utf8(bytes).unwrap()
}

pub struct Origin {
    pub port: u16,
    pub hits: Arc<AtomicUsize>,
}

impl Origin {
    pub async fn start() -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let seen = hits.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let seen = seen.clone();
                tokio::spawn(async move {
                    if !head(&mut socket).await.starts_with("GET ") {
                        return;
                    }
                    seen.fetch_add(1, Ordering::SeqCst);
                    let _ = socket
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}",
                        )
                        .await;
                });
            }
        });
        Self { port, hits }
    }
}

pub struct Relay {
    pub url: String,
    pub targets: Arc<Mutex<Vec<String>>>,
}

impl Relay {
    pub async fn start(port: u16, status: u16) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let targets = Arc::new(Mutex::new(Vec::new()));
        let seen = targets.clone();
        tokio::spawn(async move {
            while let Ok((mut client, _)) = listener.accept().await {
                let seen = seen.clone();
                tokio::spawn(async move {
                    let headers = head(&mut client).await;
                    let Some(target) = headers
                        .lines()
                        .next()
                        .and_then(|line| line.strip_prefix("CONNECT "))
                        .and_then(|line| line.strip_suffix(" HTTP/1.1"))
                    else {
                        return;
                    };
                    assert!(
                        !headers
                            .to_ascii_lowercase()
                            .contains("proxy-authorization:")
                    );
                    seen.lock().unwrap().push(target.to_owned());
                    client
                        .write_all(format!("HTTP/1.1 {status} Fixture\r\n\r\n").as_bytes())
                        .await
                        .unwrap();
                    if status == 200 {
                        let mut origin = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
                        let _ = tokio::io::copy_bidirectional(&mut client, &mut origin).await;
                    }
                });
            }
        });
        Self { url, targets }
    }
}
