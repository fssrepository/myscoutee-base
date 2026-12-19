use crate::domain::platform::{PushMessage, WebPush};
use serde_json::{Value, json};

// Firebase receives the original device token. The ios: prefix is internal to the outbox.
pub(super) fn alert(m: &PushMessage, p: &WebPush, token: &str) -> Value {
    json!({"token":token,"data":m.data,"apns":{
    "headers":{"apns-push-type":"alert","apns-priority":"10"},
    "payload":{"aps":{"alert":{"title":p.title,"body":p.body},"sound":"default"}}
    }})
}
