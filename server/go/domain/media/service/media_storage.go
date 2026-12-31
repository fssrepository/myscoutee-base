package service

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/fssrepository/myscoutee-base/server/go/common/util"
	"github.com/fssrepository/myscoutee-base/server/go/domain/media/api"
)

const DeletionJob = "media-deletion"

type DeletionQueue interface {
	Enqueue(context.Context, *string, []string) error
	Run(context.Context, string, time.Time) error
}

type Storage struct {
	Store          ObjectStore
	Demo, Operator bool
}

type Upload struct {
	Name, ContentType string
	Data              []byte
}

type variant struct{ name, geometry, quality string }

var variants = []variant{{"small.webp", "128x128>", "76"}, {"medium.webp", "640x640>", "82"}, {"large.webp", "1280x1280>", "86"}}
var safeExt = regexp.MustCompile(`^\.[a-z0-9]{1,8}$`)

func mimeType(raw string) string {
	s, _, _ := strings.Cut(raw, ";")
	return strings.ToLower(strings.TrimSpace(s))
}

func isImage(s string) bool {
	switch s {
	case "image/jpeg", "image/png", "image/webp", "image/gif":
		return true
	}
	return false
}

func extension(name, mime string) string {
	name = strings.TrimSpace(name)
	if i := strings.LastIndexByte(name, '.'); i >= 0 && i < len(name)-1 {
		return strings.ToLower(name[i:])
	}
	switch mime {
	case "image/png":
		return ".png"
	case "image/webp":
		return ".webp"
	case "image/gif":
		return ".gif"
	case "image/svg+xml":
		return ".svg"
	case "audio/mpeg":
		return ".mp3"
	case "audio/mp4", "audio/aac":
		return ".m4a"
	case "audio/ogg":
		return ".ogg"
	case "audio/webm":
		return ".webm"
	case "audio/wav", "audio/x-wav":
		return ".wav"
	}
	if strings.HasPrefix(mime, "audio/") {
		return ".audio"
	}
	return ".jpg"
}

func (s Storage) namespace(entity string) string {
	if s.Demo {
		return "public/demo"
	}
	if entity == "deployment-branding-logo" && s.Operator {
		return "public/branding"
	}
	return "private"
}

func objectURL(key string) string {
	prefix := "/api/media/private?key="
	if api.PublicKey(key) {
		prefix = "/media/public?key="
	}
	return prefix + api.EncodedKey(key)
}

func objectID() string { return fmt.Sprintf("%d-%s", time.Now().UnixMilli(), util.UUID()) }
func (s Storage) StoreFile(ctx context.Context, kind, owner, entity string, file Upload) (string, error) {
	owner = api.StorageSegment(owner)
	entity = api.StorageSegment(entity)
	if s.Store == nil || owner == "" || len(file.Data) == 0 {
		return "", nil
	}
	mime := mimeType(file.ContentType)
	prefix := s.namespace(entity)
	switch kind {
	case "documents":
		prefix = "private"
		if len(file.Data) > 10485760 {
			return "", nil
		}
		switch file.ContentType {
		case "application/pdf", "text/plain", "text/csv", "application/msword", "application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/vnd.oasis.opendocument.text", "application/vnd.oasis.opendocument.spreadsheet":
		default:
			return "", nil
		}
	case "audio":
		switch mime {
		case "audio/mpeg", "audio/mp4", "audio/aac", "audio/ogg", "audio/webm", "audio/wav", "audio/x-wav":
		default:
			return "", nil
		}
	default:
		return "", nil
	}
	key := strings.Join([]string{prefix, kind, owner, cmp.Or(entity, "shared"), objectID() + extension(file.Name, mime)}, "/")
	if !api.ValidKey(key) {
		return "", nil
	}
	if err := s.Store.Put(ctx, key, mime, file.Data); err != nil {
		return "", err
	}
	return objectURL(key), nil
}

func (s Storage) Load(ctx context.Context, key string) (*api.StoredMediaObject, error) {
	if s.Store == nil || strings.TrimSpace(key) == "" {
		return nil, nil
	}
	return s.Store.Get(ctx, strings.TrimSpace(key))
}

func (s Storage) Delete(ctx context.Context, ref string) error {
	key := api.ExtractKey(ref)
	if s.Store == nil || strings.TrimSpace(key) == "" {
		return nil
	}
	if group := api.ImageGroup(key); group != "" {
		return s.deleteGroup(ctx, group)
	}
	return s.Store.Delete(ctx, key)
}

func (s Storage) deleteGroup(ctx context.Context, group string) error {
	if err := s.Store.Delete(ctx, group+"/original"); err != nil {
		return err
	}
	for _, v := range variants {
		if err := s.Store.Delete(ctx, group+"/"+v.name); err != nil {
			return err
		}
	}
	return nil
}

func (s Storage) StoreImageSet(ctx context.Context, owner, entity string, image Upload, imported bool) (*api.StoredImageSet, error) {
	owner = api.StorageSegment(owner)
	entity = api.StorageSegment(entity)
	mime := mimeType(image.ContentType)
	if s.Store == nil || owner == "" || len(image.Data) == 0 || !isImage(mime) || imported && entity == "" {
		return nil, nil
	}
	id := objectID()
	if imported {
		digest := sha256.New()
		digest.Write([]byte(mime + "\x00"))
		digest.Write(image.Data)
		id = "import-" + hex.EncodeToString(digest.Sum(nil))
	}
	group := strings.Join([]string{s.namespace(entity), "images", owner, cmp.Or(entity, "shared"), id}, "/")
	if !api.ValidKey(group) {
		return nil, nil
	}
	original := group + "/original"
	if err := s.Store.Put(ctx, original, mime, image.Data); err != nil {
		return nil, err
	}
	if err := s.storeVariants(ctx, group, image, mime); err != nil {
		if !imported {
			err = errors.Join(err, s.deleteGroup(ctx, group))
		}
		return nil, err
	}
	large := objectURL(group + "/large.webp")
	return &api.StoredImageSet{ImageURL: large, OriginalURL: objectURL(original), SmallURL: objectURL(group + "/small.webp"), MediumURL: objectURL(group + "/medium.webp"), LargeURL: large}, nil
}

func (s Storage) storeVariants(ctx context.Context, group string, image Upload, mime string) error {
	dir, err := os.MkdirTemp("", "myscoutee-image-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	return s.storeVariantsIn(ctx, dir, group, image, mime)
}

func (s Storage) storeVariantsIn(ctx context.Context, dir, group string, image Upload, mime string) error {
	ext := extension(image.Name, mime)
	if !safeExt.MatchString(ext) {
		ext = ".img"
	}
	input := filepath.Join(dir, "source"+ext)
	if err := os.WriteFile(input, image.Data, 0600); err != nil {
		return err
	}
	for _, v := range variants {
		output := filepath.Join(dir, v.name)
		var data []byte
		for _, cmd := range []string{"magick", "convert"} {
			deadline, cancel := context.WithTimeout(ctx, 12*time.Second)
			err := exec.CommandContext(deadline, cmd, input, "-auto-orient", "-strip", "-resize", v.geometry, "-quality", v.quality, output).Run()
			cancel()
			if err == nil {
				data, err = os.ReadFile(output)
				if err == nil && len(data) > 0 {
					break
				}
			}
		}
		if len(data) == 0 {
			return errors.New("image conversion failed")
		}
		if err := s.Store.Put(ctx, group+"/"+v.name, "image/webp", data); err != nil {
			return err
		}
	}
	return nil
}
