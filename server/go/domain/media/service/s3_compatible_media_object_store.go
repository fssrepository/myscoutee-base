package service

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"io"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"github.com/aws/smithy-go"
	"github.com/aws/smithy-go/transport/http"

	"github.com/fssrepository/myscoutee-base/server/go/domain/media/api"
)

type DeleteFailure struct{ Key, Code string }
type ObjectStore interface {
	Put(context.Context, string, string, []byte) error
	Get(context.Context, string) (*api.StoredMediaObject, error)
	Delete(context.Context, string) error
	DeleteBatch(context.Context, []string) ([]DeleteFailure, error)
}

type S3Store struct {
	client  *s3.Client
	bucket  string
	mu      sync.Mutex
	ensured bool
}

func NewObjectStore() *S3Store {
	env := os.Getenv
	if strings.EqualFold(env("MEDIA_ENABLED"), "false") {
		return nil
	}
	endpoint, defaultKey := "http://localhost:9000", "minioadmin"
	if env("SPRING_PROFILES_ACTIVE") == "prod" {
		endpoint = "http://minio:9000"
		defaultKey = ""
	}
	key, secret := cmp.Or(env("MEDIA_OBJECT_STORE_ACCESS_KEY"), env("MINIO_ROOT_USER"), defaultKey), cmp.Or(env("MEDIA_OBJECT_STORE_SECRET_KEY"), env("MINIO_ROOT_PASSWORD"), defaultKey)
	if key == "" || secret == "" {
		return nil
	}
	return &S3Store{bucket: cmp.Or(env("MEDIA_BUCKET"), "myscoutee-media"), client: s3.New(s3.Options{
		Region: cmp.Or(env("MEDIA_OBJECT_STORE_REGION"), "eu-central-1"), BaseEndpoint: aws.String(cmp.Or(env("MEDIA_OBJECT_STORE_ENDPOINT"), endpoint)), UsePathStyle: !strings.EqualFold(env("MEDIA_OBJECT_STORE_PATH_STYLE"), "false"),
		Credentials: credentials.NewStaticCredentialsProvider(key, secret, ""),
	})}
}

func (s *S3Store) ensure(ctx context.Context, renew bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ensured && !renew {
		return nil
	}
	s.ensured = false
	if _, err := s.client.HeadBucket(ctx, &s3.HeadBucketInput{Bucket: &s.bucket}); err != nil {
		var e *http.ResponseError
		if !errors.As(err, &e) || e.HTTPStatusCode() != 404 {
			return err
		}
		if _, err = s.client.CreateBucket(ctx, &s3.CreateBucketInput{Bucket: &s.bucket}); err != nil {
			return err
		}
	}
	s.ensured = true
	return nil
}

func (s *S3Store) Put(ctx context.Context, key, mime string, data []byte) error {
	for i := 0; ; i++ {
		if err := s.ensure(ctx, i > 0); err != nil {
			return err
		}
		_, err := s.client.PutObject(ctx, &s3.PutObjectInput{Bucket: &s.bucket, Key: &key, ContentType: &mime, Body: bytes.NewReader(data)})
		var api smithy.APIError
		if i > 0 || !errors.As(err, &api) || api.ErrorCode() != "NoSuchBucket" {
			return err
		}
	}
}

func (s *S3Store) Get(ctx context.Context, key string) (*api.StoredMediaObject, error) {
	res, err := s.client.GetObject(ctx, &s3.GetObjectInput{Bucket: &s.bucket, Key: &key})
	if err != nil {
		var api smithy.APIError
		if errors.As(err, &api) {
			return nil, nil
		}
		return nil, err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(res.Body)
	if len(data) == 0 || err != nil {
		return nil, err
	}
	return &api.StoredMediaObject{Bytes: data, ContentType: strings.TrimSpace(aws.ToString(res.ContentType))}, nil
}

func (s *S3Store) Delete(ctx context.Context, key string) error {
	if strings.TrimSpace(key) == "" {
		return nil
	}
	_, err := s.client.DeleteObject(ctx, &s3.DeleteObjectInput{Bucket: &s.bucket, Key: &key})
	return err
}

func (s *S3Store) DeleteBatch(ctx context.Context, keys []string) ([]DeleteFailure, error) {
	failures := []DeleteFailure{}
	if len(keys) == 0 {
		return failures, nil
	}
	if len(keys) > 1000 {
		return nil, errors.New("media delete batch exceeds storage limit")
	}
	objects := make([]types.ObjectIdentifier, 0, len(keys))
	for _, key := range keys {
		objects = append(objects, types.ObjectIdentifier{Key: &key})
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	result, err := s.client.DeleteObjects(ctx, &s3.DeleteObjectsInput{Bucket: &s.bucket, Delete: &types.Delete{Objects: objects, Quiet: aws.Bool(true)}}, func(o *s3.Options) { o.RetryMaxAttempts = 1 })
	if err != nil {
		var api smithy.APIError
		if !errors.As(err, &api) {
			return nil, err
		}
		for _, key := range keys {
			failures = append(failures, DeleteFailure{key, api.ErrorCode()})
		}
	} else {
		for _, e := range result.Errors {
			if code := aws.ToString(e.Code); code != "NoSuchKey" {
				failures = append(failures, DeleteFailure{aws.ToString(e.Key), code})
			}
		}
	}
	return failures, nil
}
