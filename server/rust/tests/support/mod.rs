//! Test-only MongoDB replies for the Rust driver. Each test gets its own loopback
//! listener. Only application commands consume the queued replies.
use mongodb::{Client, Database, bson::{Document, doc, to_vec}};
use std::{collections::VecDeque, io, sync::{Arc, Mutex}};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
};

struct Script {
    replies: VecDeque<Document>,
    commands: Vec<Document>,
}

pub struct Mongo {
    pub db: Database,
    script: Arc<Mutex<Script>>,
    listener: JoinHandle<()>,
}

impl Drop for Mongo {
    fn drop(&mut self) {
        self.listener.abort();
    }
}

impl Mongo {
    pub async fn new(replies: Vec<Document>) -> Self {
        let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let uri = format!(
            "mongodb://{}/?directConnection=true&retryReads=false&serverSelectionTimeoutMS=2000&connectTimeoutMS=2000",
            socket.local_addr().unwrap()
        );
        let script = Arc::new(Mutex::new(Script { replies: replies.into(), commands: vec![] }));
        let state = script.clone();
        let listener = tokio::spawn(async move {
            let mut connections = tokio::task::JoinSet::new();
            while let Ok((stream, _)) = socket.accept().await {
                connections.spawn(connection(stream, state.clone()));
            }
        });
        let db = Client::with_uri_str(uri).await.unwrap().database("test");
        Self { db, script, listener }
    }

    pub fn commands(&self) -> Vec<Document> {
        let state = self.script.lock().unwrap();
        assert!(state.replies.is_empty(), "unused replies: {:?}", state.replies);
        state.commands.clone()
    }
}

pub fn cursor(collection: &str, rows: Vec<Document>) -> Document {
    doc! {"ok": 1, "cursor": {"id": 0_i64, "ns": format!("test.{collection}"), "firstBatch": rows}}
}

async fn connection(mut stream: TcpStream, script: Arc<Mutex<Script>>) -> io::Result<()> {
    while let Ok(size) = stream.read_i32_le().await {
        if !(21..=1_048_576).contains(&size) {
            return Err(io::Error::other("invalid test command size"));
        }
        let request = stream.read_i32_le().await?;
        let _response_to = stream.read_i32_le().await?;
        let opcode = stream.read_i32_le().await?;
        let mut message = vec![0; size as usize - 16];
        stream.read_exact(&mut message).await?;
        // OP_QUERY handshakes have a namespace plus skip/return counts.
        // OP_MSG body section zero follows the flags and section kind.
        let start = match opcode {
            2004 => message[4..].iter().position(|&b| b == 0).map(|pos| pos + 13),
            2013 if message[4] == 0 => Some(5),
            _ => None,
        };
        let mut body = start.and_then(|i| message.get(i..)).ok_or_else(|| io::Error::other("unexpected opcode"))?;
        let mut command = Document::from_reader(&mut body).map_err(io::Error::other)?;
        // The driver can send inserts as OP_MSG document sequences after the command body.
        while opcode == 2013 && body.first() == Some(&1) {
            let size = body.get(1..5).ok_or_else(|| io::Error::other("missing sequence size"))?;
            let size = u32::from_le_bytes(size.try_into().unwrap()) as usize;
            let sequence = body.get(5..1 + size).ok_or_else(|| io::Error::other("invalid sequence size"))?;
            let end = sequence.iter().position(|&b| b == 0).ok_or_else(|| io::Error::other("missing sequence name"))?;
            let name = std::str::from_utf8(&sequence[..end]).map_err(io::Error::other)?;
            let mut rows = &sequence[end + 1..];
            let mut documents = Vec::new();
            while !rows.is_empty() {
                documents.push(Document::from_reader(&mut rows).map_err(io::Error::other)?);
            }
            command.insert(name, documents);
            body = &body[1 + size..];
        }
        let response = match command.keys().next().map(|s| s.to_ascii_lowercase()).as_deref() {
            Some("hello" | "ismaster") => doc! {
                "ok": 1, "ismaster": true, "isWritablePrimary": true,
                "logicalSessionTimeoutMinutes": 30, "setName": "mock",
                "hosts": [stream.local_addr()?.to_string()],
                "minWireVersion": 0, "maxWireVersion": 25,
                "maxBsonObjectSize": 16777216, "maxMessageSizeBytes": 48000000, "maxWriteBatchSize": 100000
            },
            Some("endsessions") => doc! {"ok": 1},
            _ => {
                let mut state = script.lock().unwrap();
                state.commands.push(command);
                state.replies.pop_front().unwrap_or_else(|| doc! {"ok": 0, "code": 2, "errmsg": "unexpected command"})
            }
        };
        let bytes = to_vec(&response).unwrap();
        let mut frame = Vec::new();
        let legacy = opcode == 2004;
        for value in [bytes.len() as i32 + if legacy { 36 } else { 21 }, 1, request, if legacy { 1 } else { 2013 }, 0] {
            frame.extend(value.to_le_bytes());
        }
        if legacy {
            frame.extend([0; 12]);
            frame.extend(1_i32.to_le_bytes());
        } else {
            frame.push(0);
        }
        frame.extend(bytes);
        stream.write_all(&frame).await?;
    }
    Ok(())
}
