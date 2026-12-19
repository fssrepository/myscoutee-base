use crate::common::bootstrap::Error;
use redis::{aio::ConnectionManager, streams::StreamReadReply};
use std::{sync::Arc, time::Duration};
use tokio::{sync::OnceCell, time::timeout};

#[derive(Clone)]
pub struct Client {
    client: redis::Client,
    connection: Arc<OnceCell<ConnectionManager>>,
}
pub struct StreamRecord {
    pub id: String,
    pub payload: String,
}

// A blocking XREAD must not delay commands on the publisher's multiplexed connection.
pub struct PayloadReader(redis::aio::MultiplexedConnection);
impl PayloadReader {
    pub async fn read(
        &mut self,
        offsets: &std::collections::BTreeMap<String, String>,
        count: i32,
        block: Duration,
    ) -> Result<Vec<(String, Vec<StreamRecord>)>, Error> {
        if offsets.is_empty() {
            return Ok(vec![]);
        }
        let mut cmd = redis::cmd("XREAD");
        cmd.arg("COUNT").arg(count.max(1));
        if block.as_millis() > 0 {
            cmd.arg("BLOCK").arg(block.as_millis() as u64);
        }
        cmd.arg("STREAMS");
        for key in offsets.keys() {
            cmd.arg(key);
        }
        for last in offsets.values() {
            cmd.arg(last);
        }
        self.0.set_response_timeout(block + Duration::from_secs(3));
        let reply: Option<StreamReadReply> = cmd.query_async(&mut self.0).await?;
        Ok(reply
            .into_iter()
            .flat_map(|r| r.keys)
            .filter(|s| !s.ids.is_empty())
            .map(|s| {
                (
                    s.key,
                    s.ids
                        .into_iter()
                        .map(|m| StreamRecord {
                            payload: m.get("payload").unwrap_or_default(),
                            id: m.id,
                        })
                        .collect(),
                )
            })
            .collect())
    }
}
impl Client {
    pub async fn payload_reader(&self) -> Result<PayloadReader, Error> {
        Ok(PayloadReader(
            self.client.get_multiplexed_async_connection().await?,
        ))
    }

    pub fn new(addr: &str) -> Result<Self, Error> {
        Ok(Self {
            client: redis::Client::open(format!("redis://{addr}/"))?,
            connection: Arc::new(OnceCell::new()),
        })
    }
    async fn command(&self, cmd: &redis::Cmd) -> Result<(), Error> {
        timeout(Duration::from_secs(3), async {
            let mut conn = self
                .connection
                .get_or_try_init(|| self.client.get_connection_manager())
                .await?
                .clone();
            cmd.query_async::<()>(&mut conn).await
        })
        .await??;
        Ok(())
    }
    pub async fn ready(&self) -> bool {
        self.command(&redis::cmd("PING")).await.is_ok()
    }
    pub async fn trim_by_age(&self, key: &str, retention: Duration) -> Result<(), Error> {
        if key.trim().is_empty() || retention.is_zero() {
            return Ok(());
        }
        let min = time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1000000
            - retention.as_millis() as i128;
        self.command(
            redis::cmd("XTRIM")
                .arg(key)
                .arg("MINID")
                .arg(format!("{min}-0")),
        )
        .await
    }
    pub async fn delete_records(&self, key: &str, ids: &[String]) -> Result<(), Error> {
        let values = ids
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>();
        if !key.trim().is_empty() && !values.is_empty() {
            self.command(redis::cmd("XDEL").arg(key).arg(values))
                .await?
        }
        Ok(())
    }
    pub async fn append_payload(&self, key: &str, payload: &str) -> Result<(), Error> {
        self.command(
            redis::cmd("XADD")
                .arg(key)
                .arg("*")
                .arg("payload")
                .arg(payload),
        )
        .await
    }

    pub async fn append_session_payload(
        &self,
        key: &str,
        payload: &str,
        demo: bool,
    ) -> Result<(), Error> {
        self.command(
            redis::cmd("XADD")
                .arg(key)
                .arg("*")
                .arg("payload")
                .arg(payload)
                .arg("demo")
                .arg(demo.to_string()),
        )
        .await
    }
    // A blocked stream read must not hold up PING, XADD or the other consumers.
    pub async fn read_session_stream(
        &self,
        key: &str,
        last: &mut String,
        block: Duration,
        receive: impl Fn(&str, bool),
    ) -> Result<(), Error> {
        let mut conn = self.client.get_multiplexed_async_connection().await?;
        conn.set_response_timeout(block + Duration::from_secs(3));
        loop {
            let mut cmd = redis::cmd("XREAD");
            cmd.arg("COUNT").arg(100);
            if !block.is_zero() {
                cmd.arg("BLOCK").arg(block.as_millis() as u64);
            }
            let rows: Option<StreamReadReply> = cmd
                .arg("STREAMS")
                .arg(key)
                .arg(&*last)
                .query_async(&mut conn)
                .await?;
            let mut seen = false;
            for stream in rows.into_iter().flat_map(|r| r.keys) {
                for row in stream.ids {
                    seen = true;
                    // Records predating mode tagging cannot be replayed safely.
                    if let Some(demo) = row
                        .get::<String>("demo")
                        .and_then(|v| v.parse::<bool>().ok())
                        && let Some(payload) = row.get::<String>("payload")
                    {
                        receive(&payload, demo);
                    }
                    *last = row.id;
                }
            }
            if !seen {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
    }
}
