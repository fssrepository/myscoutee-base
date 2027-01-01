mod support;

use mongodb::bson::{Document, doc};
use myscoutee_base::common::page_total;
use support::{Mongo, cursor};

#[tokio::test]
async fn page_total_uses_the_row_count_on_short_pages() {
    let mongo = Mongo::new(vec![]).await;
    let collection = mongo.db.collection::<Document>("records");
    for (offset, rows, expected) in [(0, 0, 0), (0, 3, 3), (12, 1, 13)] {
        let total = page_total(&collection, doc! {}, offset, 12, rows).await.unwrap();
        assert_eq!(total, expected);
    }
    assert!(mongo.commands().is_empty());
}

#[tokio::test]
async fn page_total_preserves_filter_on_full_and_past_end_pages() {
    let mongo = Mongo::new(vec![
        cursor("records", vec![doc! {"n": 15}]),
        cursor("records", vec![doc! {"n": 15}]),
        doc! {"ok": 0, "code": 2, "errmsg": "count failed"},
    ]).await;
    let collection = mongo.db.collection::<Document>("records");
    let filter = doc! {"owner": "member"};
    for (offset, rows) in [(0, 12), (24, 0)] {
        assert_eq!(page_total(&collection, filter.clone(), offset, 12, rows).await.unwrap(), 15);
    }
    assert!(page_total(&collection, filter.clone(), 24, 12, 0).await.is_err());
    let commands = mongo.commands();
    assert_eq!(commands.len(), 3);
    for command in commands {
        assert_eq!(command.get_str("aggregate").unwrap(), "records");
        let pipeline = command.get_array("pipeline").unwrap();
        assert_eq!(pipeline[0].as_document().unwrap(), &doc! {"$match": &filter});
    }
}
