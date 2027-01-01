//! Test-only Redis command recorder, following the loopback Mongo fixture.
use crate::common::redis::Client;
use std::io;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
};

async fn count(socket: &mut BufReader<TcpStream>, marker: char) -> io::Result<usize> {
    let mut line = String::new();
    socket.read_line(&mut line).await?;
    line.trim().strip_prefix(marker).and_then(|n| n.parse().ok())
        .ok_or_else(|| io::ErrorKind::InvalidData.into())
}

async fn command(socket: &mut BufReader<TcpStream>) -> io::Result<Vec<String>> {
    let mut args = Vec::new();
    for _ in 0..count(socket, '*').await? {
        let n = count(socket, '$').await?;
        let mut bytes = vec![0; n + 2];
        socket.read_exact(&mut bytes).await?;
        args.push(String::from_utf8_lossy(&bytes[..n]).into_owned());
    }
    Ok(args)
}

pub async fn recording(replies: Vec<&'static str>) -> (Client, JoinHandle<Vec<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let client = Client::new(&listener.local_addr().unwrap().to_string()).unwrap();
    let recorder = tokio::spawn(async move {
        let mut socket = BufReader::new(listener.accept().await.unwrap().0);
        let mut commands = Vec::new();
        for reply in replies {
            loop {
                let args = command(&mut socket).await.unwrap();
                if args[0].eq_ignore_ascii_case("CLIENT") {
                    socket.get_mut().write_all(b"+OK\r\n").await.unwrap();
                    continue;
                }
                commands.push(args);
                socket.get_mut().write_all(reply.as_bytes()).await.unwrap();
                break;
            }
        }
        commands
    });
    (client, recorder)
}
