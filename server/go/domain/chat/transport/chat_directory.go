package transport

import (
	"context"
	"errors"

	support "github.com/fssrepository/myscoutee-base/server/go/common/transport"
	"github.com/fssrepository/myscoutee-base/server/go/domain/chat/dto"
)

const (
	Directory   = "/_internal/v1/chat/directory/"
	Entry       = Directory + "entry"
	Entries     = Directory + "entries"
	Unread      = Directory + "unread-version"
	Counts      = Directory + "support-counts"
	Visibility  = "/_internal/v1/chat/media-visibility"
	MaxResponse = 2 << 20
)

type Remote struct{ support.Remote }

func (r Remote) FindByOwner(ctx context.Context, owner, chat *string) (*dto.ChatDirectoryEntryDTO, error) {
	path, err := support.QueryPath(Entry, map[string]*string{"ownerId": owner, "chatId": chat})
	if err != nil {
		return nil, err
	}
	var v dto.ChatDirectoryEntryDTO
	if err = r.Read(ctx, path, "chat.directory-entry", MaxResponse, &v); err != nil {
		var remote *support.RemoteError
		if errors.As(err, &remote) && remote.Status == 404 && remote.RemoteCode == "NOT_FOUND" {
			return nil, nil
		}
		return nil, err
	}
	return &v, nil
}

func (r Remote) FindByChat(ctx context.Context, chat *string) ([]dto.ChatDirectoryEntryDTO, error) {
	path, err := support.QueryPath(Entries, map[string]*string{"chatId": chat})
	if err != nil {
		return nil, err
	}
	var entries []*dto.ChatDirectoryEntryDTO
	if err = r.Read(ctx, path, "chat.directory-entries", MaxResponse, &entries); err != nil {
		return nil, err
	}
	result := make([]dto.ChatDirectoryEntryDTO, 0, len(entries))
	for _, v := range entries {
		if v == nil {
			return nil, support.ErrInvalid
		}
		result = append(result, *v)
	}
	return result, nil
}

func (r Remote) UnreadVersion(ctx context.Context, owner *string) (string, error) {
	path, err := support.QueryPath(Unread, map[string]*string{"ownerId": owner})
	if err != nil {
		return "", err
	}
	var value dto.ChatUnreadVersionDTO
	err = r.Read(ctx, path, "chat.unread-version", 4096, &value)
	return value.Version, err
}

func (r Remote) SupportCaseCounts(ctx context.Context, group *string) (map[string]int32, error) {
	path, err := support.QueryPath(Counts, map[string]*string{"baseGroupId": group})
	if err != nil {
		return nil, err
	}
	var result map[string]*int32
	if err = r.Read(ctx, path, "chat.support-counts", 65536, &result); err != nil {
		return nil, err
	}
	counts := map[string]int32{}
	for k, n := range result {
		if n == nil || *n < 0 {
			return nil, support.ErrInvalid
		}
		counts[k] = *n
	}
	return counts, nil
}
