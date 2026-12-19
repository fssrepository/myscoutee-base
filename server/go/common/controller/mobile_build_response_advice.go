package controller

import (
	"bufio"
	"cmp"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

var agent = regexp.MustCompile(`(?:^| )MyScouteeMobile/(Android|iOS) MyScouteeBuild/(apk|play|huawei|ios)/([1-9][0-9]{0,9})$`)

type builds struct {
	sync.Mutex
	file                string
	defaults, published map[string]int64
	checked             time.Time
}

func number(s string) int64 {
	n, err := strconv.ParseInt(s, 10, 32)
	if err != nil {
		return 0
	}
	return n
}

func NewBuilds(defaultAPK string) *builds {
	b := &builds{file: cmp.Or(os.Getenv("MOBILE_BUILD_FILE"), "/etc/myscoutee/update/mobile-builds.properties"), defaults: map[string]int64{}}
	for _, ch := range []string{"apk", "play", "huawei", "ios"} {
		v := os.Getenv("MOBILE_" + strings.ToUpper(ch) + "_BUILD")
		if ch == "apk" && v == "" {
			v = defaultAPK
		}
		b.defaults[ch] = number(v)
	}
	return b
}

func (b *builds) refresh() {
	b.checked = time.Now()
	b.published = map[string]int64{}
	f, err := os.Open(b.file)
	if err != nil {
		return
	}
	defer f.Close()
	lines := bufio.NewScanner(f)
	for lines.Scan() {
		k, v, ok := strings.Cut(lines.Text(), "=")
		if ok {
			b.published[strings.TrimSpace(k)] = number(strings.TrimLeft(v, " \t"))
		}
	}
	if lines.Err() != nil {
		clear(b.published)
	}
}

func (b *builds) Advertise(h http.Header, ua string) {
	if !strings.Contains(ua, "MyScouteeBuild/") {
		return
	}
	m := agent.FindStringSubmatch(ua)
	if m == nil || (m[1] == "iOS") != (m[2] == "ios") {
		return
	}
	installed, _ := strconv.ParseInt(m[3], 10, 64)
	b.Lock()
	defer b.Unlock()
	if time.Since(b.checked) >= 5*time.Second {
		b.refresh()
	}
	latest, ok := b.published[m[2]]
	if !ok {
		latest = b.defaults[m[2]]
	}
	if latest > installed {
		h.Set("X-MyScoutee-Mobile-Build", fmt.Sprintf("%s/%d", m[2], latest))
	}
}
