use crate::{
    common::security::media::authenticate_media,
    domain::{
        access::{
            access_control::allows,
            media_policy_facts::{Resources, can_read},
        },
        accounts::{AccountLogin, auth::Authenticated},
        chat::{controller::chats::ChatState, mapper::chat::text},
        media::{S3Store, Storage, StoredImageSet, Upload, public_key, valid_key},
    },
};
use axum::{
    Extension, Json, Router,
    body::Body,
    extract::{DefaultBodyLimit, Multipart, Query, State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode, Uri, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
const BUSY: StatusCode = StatusCode::SERVICE_UNAVAILABLE;
const BAD: StatusCode = StatusCode::BAD_REQUEST;
const DENIED: StatusCode = StatusCode::FORBIDDEN;

#[derive(Clone)]
struct Media {
    store: Option<Arc<S3Store>>,
    chats: ChatState,
    resources: Option<Resources>,
}
pub fn routes(
    login: Arc<AccountLogin>,
    chats: ChatState,
    resources: Option<Resources>,
    store: Option<Arc<S3Store>>,
) -> Router {
    let media = Media {
        store,
        chats,
        resources,
    };
    Router::new()
        .route("/media/public", get(public))
        .route("/media/private", get(private))
        .route("/media/images/import", post(import))
        .route("/media/images", post(upload))
        .route("/media/documents", post(upload))
        .route("/media/audio", post(upload))
        .layer(DefaultBodyLimit::max(10 << 20))
        .layer(Extension(media))
        .with_state(login)
}
#[derive(Deserialize)]
struct Key {
    key: String,
}
async fn public(
    Extension(m): Extension<Media>,
    Query(Key { key }): Query<Key>,
) -> Result<Response, StatusCode> {
    if let Some(response) = public_redirect(&key)? {
        return Ok(response);
    }
    load(m, &key, true).await
}
fn public_redirect(key: &str) -> Result<Option<Response>, StatusCode> {
    if !valid_key(key) {
        return Err(BAD);
    }
    if !public_key(key) {
        let encoded = crate::domain::media::encoded_key(key);
        return Response::builder()
            .status(StatusCode::TEMPORARY_REDIRECT)
            .header(
                header::LOCATION,
                format!("/api/media/private?key={encoded}"),
            )
            .header(header::CACHE_CONTROL, "no-store")
            .body(Body::empty())
            .map(Some)
            .map_err(|_| BAD);
    }
    Ok(None)
}
async fn private(
    State(login): State<Arc<AccountLogin>>,
    #[cfg(feature = "transport")] viewer: Option<
        Extension<crate::common::security::media::VerifiedViewer>,
    >,
    Extension(m): Extension<Media>,
    uri: Uri,
    h: HeaderMap,
    Query(Key { key }): Query<Key>,
) -> Result<Response, StatusCode> {
    let a = login.select(&uri, &h);
    let demo = a.sessions.demo;
    #[cfg(feature = "transport")]
    let verified = viewer.map(|Extension(v)| v.0);
    #[cfg(not(feature = "transport"))]
    let verified: Option<String> = None;
    let Some(viewer) = (match verified {
        Some(id) => Some(id),
        None => authenticate_media(&h, demo, &a.sessions)
            .await
            .map_err(|_| BUSY)?,
    }) else {
        return Ok((
            StatusCode::UNAUTHORIZED,
            [(header::CACHE_CONTROL, "no-store")],
        )
            .into_response());
    };
    if !valid_key(&key) {
        return Err(BAD);
    }
    let user = a
        .find_user(&viewer)
        .await?
        .filter(|u| text(u, "userId") == viewer)
        .ok_or(DENIED)?;
    let chat = m
        .chats
        .clone()
        .for_profile(a.db(), &login.databases.redis, demo, &user);
    if !can_read(&chat, &key, m.resources).await.map_err(|_| BUSY)?
        || !allows(
            a.db(),
            "media.read",
            &viewer,
            &viewer,
            &key,
            &[("actorCanReadMedia", true)],
        )
        .await
        .map_err(|_| BUSY)?
    {
        return Err(DENIED);
    }
    load(m, &key, false).await
}
async fn load(m: Media, key: &str, public: bool) -> Result<Response, StatusCode> {
    let store = m.store.as_deref().ok_or(StatusCode::NOT_FOUND)?;
    let object = Storage {
        store,
        demo: false,
        operator: false,
    }
    .load(key)
    .await
    .map_err(|_| BUSY)?
    .filter(|o| !o.bytes.is_empty())
    .ok_or(StatusCode::NOT_FOUND)?;
    let content = object
        .content_type
        .parse::<mime::Mime>()
        .unwrap_or(mime::APPLICATION_OCTET_STREAM);
    let mut response = Response::builder()
        .header(header::CONTENT_TYPE, content.as_ref())
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(
            header::CACHE_CONTROL,
            if public {
                "max-age=31536000, public"
            } else {
                "no-store, private"
            },
        );
    if key.starts_with("private/documents/") {
        response = response.header(header::CONTENT_DISPOSITION, "attachment");
    }
    response.body(Body::from(object.bytes)).map_err(|_| BUSY)
}

async fn check(
    a: &Authenticated,
    owner: &str,
    key: &str,
    required: bool,
) -> Result<(), StatusCode> {
    if !required && a.optional {
        return Ok(());
    }
    let actor = a.selected_id().ok_or(DENIED)?;
    if !allows(&a.db, key, actor, owner, owner, &[])
        .await
        .map_err(|_| BUSY)?
    {
        return Err(DENIED);
    }
    Ok(())
}
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Import {
    owner_id: String,
    entity_id: Option<String>,
    image_url: String,
}
async fn import(
    a: Authenticated,
    Extension(m): Extension<Media>,
    body: Result<Json<Import>, JsonRejection>,
) -> Result<Json<Value>, StatusCode> {
    let Json(req) = body.map_err(|_| BAD)?;
    check(&a, &req.owner_id, "user.media.import", false).await?;
    let Some(store) = m.store.as_deref() else {
        return Ok(image_response(None));
    };
    let storage = Storage {
        store,
        demo: a.demo,
        operator: a.principal.operator,
    };
    let images = storage
        .import_image_set(
            &req.owner_id,
            req.entity_id.as_deref().unwrap_or_default(),
            &req.image_url,
        )
        .await
        .unwrap_or_default();
    Ok(image_response(images))
}

async fn upload(
    a: Authenticated,
    Extension(m): Extension<Media>,
    uri: Uri,
    mut multipart: Multipart,
) -> Result<Json<Value>, StatusCode> {
    let kind = uri.path().trim_start_matches("/media/");
    let part = kind.trim_end_matches('s');
    let document = kind == "documents";
    let mut owner = None;
    let mut entity = None;
    let mut file = None;
    while let Some(field) = multipart.next_field().await.map_err(|e| e.status())? {
        match field.name() {
            Some("ownerId") => owner = Some(field.text().await.map_err(|e| e.status())?),
            Some("entityId") => entity = Some(field.text().await.map_err(|e| e.status())?),
            Some(key) if key == part => {
                let name = field.file_name().unwrap_or_default().to_owned();
                let mime = field.content_type().unwrap_or_default().to_owned();
                file = Some((name, mime, field.bytes().await.map_err(|e| e.status())?));
            }
            _ => (),
        }
    }
    let owner = owner.ok_or(BAD)?;
    if document && entity.is_none() {
        return Err(BAD);
    }
    let entity = entity.unwrap_or_default();
    check(&a, &owner, "user.media.upload", document).await?;
    let (name, mime, data) = file.ok_or(BAD)?;
    let file = Upload {
        name: &name,
        content_type: &mime,
        data: &data,
    };
    let unavailable = if document { BAD } else { BUSY };
    let store = m.store.as_deref().ok_or(unavailable)?;
    let storage = Storage {
        store,
        demo: a.demo,
        operator: a.principal.operator,
    };
    if kind == "images" {
        let result = storage
            .store_image_set(&owner, &entity, file, false)
            .await
            .map_err(|_| BUSY)?
            .filter(|s| !s.image_url.is_empty())
            .ok_or(BUSY)?;
        return Ok(image_response(Some(result)));
    }
    let url = storage
        .store_file(kind, &owner, &entity, file)
        .await
        .map_err(|_| unavailable)?
        .ok_or(unavailable)?;
    Ok(Json(json!({"uploaded":true,"url":url})))
}
fn image_response(s: Option<StoredImageSet>) -> Json<Value> {
    let Some(s) = s.filter(|s| !s.image_url.is_empty()) else {
        return Json(
            json!({"uploaded":false,"url":null,"imageUrl":null,"imageSet":null,"originalUrl":null,"smallUrl":null,"mediumUrl":null,"largeUrl":null}),
        );
    };
    let variants = json!({"originalUrl":s.original_url,"smallUrl":s.small_url,"mediumUrl":s.medium_url,"largeUrl":s.large_url});
    Json(
        json!({"uploaded":true,"imageUrl":s.image_url,"url":s.image_url,"imageSet":variants,"originalUrl":s.original_url,"smallUrl":s.small_url,"mediumUrl":s.medium_url,"largeUrl":s.large_url}),
    )
}

#[test]
fn private_media_boundary() {
    let response = public_redirect("private/images/u/f/a b.webp")
        .unwrap()
        .unwrap();
    assert_eq!(response.status(), StatusCode::TEMPORARY_REDIRECT);
    assert_eq!(
        response.headers()[header::LOCATION],
        "/api/media/private?key=private/images/u/f/a%20b.webp"
    );
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert!(public_redirect("public/demo/a.webp").unwrap().is_none());
    assert!(public_redirect("public/demo/../private").is_err());
    use crate::common::bootstrap::resolve_demo;
    let mut h = HeaderMap::new();
    h.insert(header::AUTHORIZATION, "Bearer mca_test".parse().unwrap());
    assert!(!resolve_demo("/media/private", &h, "demo", true));
    h.insert(
        header::COOKIE,
        "myscoutee_media_session=demo.example".parse().unwrap(),
    );
    assert!(resolve_demo("/media/private", &h, "", false));
}
