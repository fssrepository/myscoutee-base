package controller

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestBuildAdviceUsesChannelAndCachesPublication(t *testing.T) {
	file := filepath.Join(t.TempDir(), "mobile.properties")
	t.Setenv("MOBILE_BUILD_FILE", file)
	t.Setenv("MOBILE_APK_BUILD", "")
	t.Setenv("MOBILE_PLAY_BUILD", "12")
	t.Setenv("MOBILE_HUAWEI_BUILD", "bad")
	t.Setenv("MOBILE_IOS_BUILD", "14")
	b := NewBuilds("10")
	check := func(suffix, want string) {
		t.Helper()
		h := http.Header{}
		b.Advertise(h, "client "+suffix)
		if got := h.Get("X-MyScoutee-Mobile-Build"); got != want {
			t.Errorf("%s got %q want %q", suffix, got, want)
		}
	}
	for _, ua := range []string{"browser", "MyScouteeBuild/apk/1", "MyScouteeMobile/iOS MyScouteeBuild/apk/1", "MyScouteeMobile/Android MyScouteeBuild/ios/1"} {
		check(ua, "")
	}
	if !b.checked.IsZero() {
		t.Fatal("unrecognized client caused a file read")
	}
	const android = "MyScouteeMobile/Android MyScouteeBuild/"
	check(android+"apk/9", "apk/10")
	check(android+"huawei/1", "")
	check(android+"play/12", "")
	check("MyScouteeMobile/iOS MyScouteeBuild/ios/10", "ios/14")
	write := func(data string) {
		t.Helper()
		if err := os.WriteFile(file, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("unrelated\n apk = 22\nplay=23\n")
	check(android+"apk/9", "apk/10")
	b.checked = time.Now().Add(-6 * time.Second)
	check(android+"apk/9", "apk/22")
	check(android+"play/12", "play/23")
	t.Setenv("MOBILE_HUAWEI_BUILD", "18")
	checkApp := NewBuilds("10")
	for _, channel := range []string{"apk/22", "play/23", "huawei/18", "ios/14"} {
		platform := "Android"
		if strings.HasPrefix(channel, "ios/") {
			platform = "iOS"
		}
		h := http.Header{}
		checkApp.Advertise(h, "client MyScouteeApp/com.example.work MyScouteeMobile/"+platform+" MyScouteeBuild/"+strings.Split(channel, "/")[0]+"/1")
		if h.Get("X-MyScoutee-Mobile-Build") != channel {
			t.Fatal(channel, h)
		}
	}
	write("apk=99\n" + strings.Repeat("x", 70000))
	b.checked = time.Time{}
	check(android+"apk/9", "apk/10")
}

func TestAPKBuildEnvironmentOverridesDefault(t *testing.T) {
	for raw, want := range map[string]int64{"": 7, "9": 9} {
		t.Setenv("MOBILE_APK_BUILD", raw)
		if got := NewBuilds("7").defaults["apk"]; got != want {
			t.Fatal(got)
		}
	}
}
