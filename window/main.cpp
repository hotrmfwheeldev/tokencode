// tokencode's window on Windows: a native program without any web parts. It starts tokencode.exe without a console,
// draws what its server sends, and stops it when the window closes. Built by window/build.sh.
// The browser page (src/gui.html) does the same over the same addresses: change both together.
#include "json.h"
#include "text.h"
#include <commctrl.h>
#include <commdlg.h>
#include <dwmapi.h>
#include <shellapi.h>
#include <shobjidl.h>
#include <wincrypt.h>
#include <windowsx.h>
#include <memory>

using std::string; using std::wstring; using std::vector;
using Fn = std::function<void()>;

// ---- state

struct Scroll { float pos = 0, to = 0, max = 0; };
struct Tool { string name, target, note; int state = 0; /* 0 runs, 1 done, 2 failed */ bool edit = false, has = false, open = false; Text out; };
struct Picture { Ref<IWICBitmapSource> src; Ref<ID2D1Bitmap> bmp; };
struct Clip { string data; vector<std::pair<size_t, size_t>> frames; double wait = 62.5; ULONGLONG began = 0; int shown = -1; };
struct Item {
  enum K { User, Reply, Think, Tools, Diff, Note, Error, Ask, Image, Round, Saved, Team } k = Note;
  string src, path; Text t; vector<Block> blocks; size_t settled = 0, keep = 0; vector<Tool> tools; vector<Picture> pics; vector<char> marks; J team;
  bool open = false, live = false, fresh = true; int id = 0, plus = 0, minus = 0; float w = 0, h = 0; std::shared_ptr<Clip> clip; /** a 3D model, and the side it is seen from */ bool solid = false; float turn = 30, tilt = 15;
};
struct Hit { string id; Box box; Fn run; wstring tip; };
struct Pick { Text *t; Box box; };
struct Row { Text t; wstring note; bool box = false, on = false; };
struct Card { string name, by, about; vector<string> repos; J plan; string fault; int state = 0; bool open = false; };
enum Modal { NONE, ASK, HUB, BENCH, MENU, CHECK, CTX, THINK };

static Canvas C; static Net N; static HWND win, msg, field; static HINSTANCE app;
static vector<std::unique_ptr<Item>> items; static int stream = -1, tools = -1;
static vector<Hit> hits; static vector<Pick> picks; static vector<std::pair<Box, Scroll *>> scrolls;
static string hot, kbd; static float mx = -1, my = -1; static bool tipOn = false; static DWORD hotSince = 0;
static Scroll logS, sideS, fileS, viewS, jobS, modalS, menuS; static bool follow = true; static Scroll *drag = nullptr; static float dragOff = 0; static Box dragBox;
static struct { Text *t = nullptr; UINT32 a = 0, b = 0; bool on = false; } sel;
static bool running = false, persistent = false, lasting = false, ready = false, panelOn = false; static string root, project, whereNote, speed;
static J chats, engines, files, jobs, load, undo, screenState, check, update, bench, hubInfo, hubProg, tune; static bool canTune = false, canBoost = false, canHub = false, updateAsked = false, updating = false;
static string nowText, nowVerb; static double nowPart = -1; static ULONGLONG nowSince = 0;
static double used = 0; static float rate[32]; static int arrived = 0; static unsigned ticks = 0, updateAt = 0;
static int tab = 0; static std::set<string> openDirs, openJobs, benchOpen, benchPick; static bool benchPicked = false;
static string shown; static vector<Text> lines; static Picture shownPic; static string viewNote; static float viewX = 0; static int viewTurn = 0;
static Modal modal = NONE; static string askTitle, askDo; static vector<Row> askRows; static std::function<void()> askRun;
static vector<Card> cards; static int hubTurn = 0; static string goal = "balanced", hubNote; static bool hubBusy = false, hubLazy = false; static unsigned hubFind = 0;
static J sizes; static Text sizeAbout, sizeSay; static int sizeTurn = 0; static unsigned sizeFind = 0; static bool sizeOk = false;
static vector<std::pair<string, Picture>> attached; static string fieldUse; static std::map<string, wstring> fieldText; static Box msgBox, fieldBox; static bool msgShow, fieldShow; static HBRUSH editBrush; static HFONT editFont; static float editScale = 0; static wstring hint;

static void redraw() { InvalidateRect(win, nullptr, FALSE); }
static wstring num(double v, int digits = 1) { wchar_t b[40]; swprintf(b, 40, L"%.*f", digits, v); return b; }
static wstring gb(double n) { return num(n / 1e9, n < 1e10 ? 1 : 0) + L" GB"; }
static wstring gib(double n) { return num(n / 1073741824, 0) + L" GB"; }
static wstring size(double n) { return n < 1e9 ? num(n / 1e6, 0) + L" MB" : gb(n); }
static wstring kctx(double n) { return num(n / 1024, 0) + L"k"; }
static wstring secs(double ms) { return ms < 60000 ? num(ms / 1000, 0) + L" s" : num(std::floor(ms / 60000), 0) + L" min " + num(std::fmod(ms, 60000) / 1000, 0) + L" s"; }
static string base(const string &p) { string s = p; while (!s.empty() && (s.back() == '/' || s.back() == '\\')) s.pop_back(); const size_t i = s.find_last_of("/\\"); return i == string::npos ? s : s.substr(i + 1); }
static wstring plural(size_t n, const wchar_t *what) { return std::to_wstring(n) + L" " + what + (n == 1 ? L"" : L"s"); }
static string body(std::initializer_list<std::pair<const char *, string>> v) { string r = "{"; for (auto &p : v) r += (r.size() > 1 ? "," : "") + J::quote(p.first) + ":" + p.second; return r + "}"; }
static string q(const string &s) { return J::quote(s); }

static Item &add(Item::K k, string src = "") { items.emplace_back(new Item); Item &i = *items.back(); i.k = k; i.src = std::move(src); return i; }
static void fault(const string &s) { if (!s.empty()) { Item &i = add(Item::Error, s); i.t = Text(W(s)); redraw(); } }
static Net::Done orFault() { return [](int code, const string &s) { if (code != 200) fault(code ? s : "tokencode does not answer."); }; }
static void fetch(const string &path, J &into, Fn then = nullptr) { N.get(path, [&into, then](int code, const string &s) { if (code == 200) { into = J::parse(s); hits.clear(); if (then) then(); redraw(); } }); }
static void copyText(const wstring &s) {
  if (!OpenClipboard(win)) return;
  EmptyClipboard(); wstring t; for (wchar_t c : s) { if (c == '\n') t += L'\r'; t += c; }
  if (HGLOBAL g = GlobalAlloc(GMEM_MOVEABLE, (t.size() + 1) * 2)) { memcpy(GlobalLock(g), t.c_str(), (t.size() + 1) * 2); GlobalUnlock(g); SetClipboardData(CF_UNICODETEXT, g); }
  CloseClipboard();
}
static wstring textOf(HWND h) { wstring s(GetWindowTextLengthW(h), 0); if (!s.empty()) GetWindowTextW(h, &s[0], (int)s.size() + 1); wstring r; for (wchar_t c : s) if (c != '\r') r += c; return r; }
static void setText(HWND h, const wstring &s) { wstring t; for (wchar_t c : s) { if (c == '\n') t += L'\r'; t += c; } SetWindowTextW(h, t.c_str()); SendMessageW(h, EM_SETSEL, t.size(), t.size()); }
static string b64(const string &s) { DWORD n = 0; CryptBinaryToStringA((BYTE *)s.data(), (DWORD)s.size(), CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF, nullptr, &n); string r(n, 0); CryptBinaryToStringA((BYTE *)s.data(), (DWORD)s.size(), CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF, &r[0], &n); r.resize(n); return r; }
static string un64(const string &s) { DWORD n = 0; CryptStringToBinaryA(s.data(), (DWORD)s.size(), CRYPT_STRING_BASE64, nullptr, &n, nullptr, nullptr); string r(n, 0); CryptStringToBinaryA(s.data(), (DWORD)s.size(), CRYPT_STRING_BASE64, (BYTE *)&r[0], &n, nullptr, nullptr); r.resize(n); return r; }

// ---- data

static void loadModels() { fetch("/engines", engines); }
static void loadTune() { N.get("/optimize", [](int c, const string &s) { canTune = c == 200 && s != "null"; redraw(); }); }
static void loadUpdate() { fetch("/update", update, [] { if (updateAsked && update["error"] && !update["busy"]) { updateAsked = false; fault(update["error"].s); } }); }
static void noPreview() { shown.clear(); viewTurn++; lines.clear(); shownPic = {}; viewNote = "Choose a file to read it here. Images the agent looks at open here too."; }
static void openFile(const string &path, bool quiet = false) {
  const int turn = ++viewTurn; if (!quiet) { tab = 1; panelOn = true; viewS = {}; viewX = 0; }
  shown = path;
  N.get("/file?path=" + enc(path), [=](int code, const string &s) {
    if (turn != viewTurn) return;
    lines.clear(); shownPic = {}; viewNote.clear(); sel.t = nullptr; picks.clear();
    string e = path.substr(path.rfind('.') == string::npos ? path.size() : path.rfind('.') + 1); for (char &c : e) c = (char)tolower(c);
    if (code != 200) viewNote = s;
    else if (string(" png jpg jpeg gif webp ").find(" " + e + " ") != string::npos) { shownPic.src = C.decode(s); if (!shownPic.src) viewNote = "Cannot show this image."; }
    else {
      wstring t = W(s); if (!t.empty() && t.back() == '\n') t.pop_back(); const vector<Span> spans = highlight(t, path); size_t at = 0, k = 0;
      while (at <= t.size()) { // one layout per line, made when it is first seen
        size_t end = t.find(L'\n', at); if (end == wstring::npos) end = t.size();
        Text l(t.substr(at, end - at), MonoSmall); if (!l.s.empty() && l.s.back() == '\r') l.s.pop_back();
        while (k < spans.size() && spans[k].at + spans[k].n <= at) k++;
        for (size_t j = k; j < spans.size() && spans[j].at < end; j++) { const size_t a = std::max<size_t>(spans[j].at, at), z = std::min<size_t>(spans[j].at + spans[j].n, end); if (z > a) l.spans.push_back({(UINT32)(a - at), (UINT32)(z - a), spans[j].kind, ""}); }
        lines.push_back(std::move(l)); at = end + 1;
      }
    }
    redraw();
  });
}
static void refresh() {
  loadModels(); loadTune(); fetch("/chats", chats); fetch("/files", files); fetch("/undo", undo); fetch("/screen", screenState); fetch("/verify", check);
  if (!shown.empty()) openFile(shown, true);
}
static unsigned refreshAt = 0;
static void soon() { refreshAt = ticks + 1; } // a reopened chat replays many events: fetch once
static void where(const string &r, const string &note) { root = r; project = base(r); whereNote = note; SetWindowTextW(win, (L"tokencode control: " + W(project)).c_str()); } // the screen helper stays away from windows with this title
static void chatPost(const char *path, const string &b) { N.send(path, b, orFault()); }

/** What is going on, and for how long. Numbers in it change without starting the clock again. */
static void setNow(string text, double part = -1) {
  if (text.empty() && running) text = "Working"; const string verb = text.substr(0, text.find(','));
  if (verb != nowVerb) { nowVerb = verb; nowSince = GetTickCount64(); } nowText = text; nowPart = part;
}
/** A clip is an AVI of JPEG pictures, so it plays here without a codec. */
static std::shared_ptr<Clip> readClip(const string &s) {
  auto c = std::make_shared<Clip>(); c->data = s; auto u32 = [&](size_t p) { return p + 4 <= s.size() ? (UINT32)(BYTE)s[p] | (UINT32)(BYTE)s[p + 1] << 8 | (UINT32)(BYTE)s[p + 2] << 16 | (UINT32)(BYTE)s[p + 3] << 24 : 0; };
  const size_t head = s.find("avih"), list = s.find("movi"); if (head == string::npos || list == string::npos) return nullptr; if (const UINT32 us = u32(head + 8)) c->wait = us / 1000.0;
  for (size_t p = list + 4; p + 8 <= s.size();) { const size_t n = u32(p + 4); if (!isdigit((BYTE)s[p]) || !isdigit((BYTE)s[p + 1]) || n > s.size() - p - 8) break; if (s[p + 2] == 'd' && n) c->frames.push_back({p + 8, n}); p += 8 + n + n % 2; }
  return c->frames.empty() ? nullptr : c;
}
static void play(const std::shared_ptr<Clip> &c) { c->began = GetTickCount64(); c->shown = -1; SetTimer(win, 4, 15, nullptr); }
static void playClips() {
  bool more = false; for (auto &i : items) { if (!i->clip || !i->clip->began) continue; Clip &c = *i->clip; const int last = (int)c.frames.size() - 1, f = std::min(last, (int)((GetTickCount64() - c.began) / c.wait));
    if (f != c.shown) { c.shown = f; Picture p; p.src = C.decode(c.data.substr(c.frames[f].first, c.frames[f].second)); if (p.src) { if (i->pics.empty()) i->fresh = true; i->pics = {p}; } redraw(); } if (f == last) c.began = 0; else more = true; }
  if (!more) KillTimer(win, 4);
}
/** The 3D model that is being turned. The app draws it, one picture at a time. */
static struct { int id = 0; float x = 0, y = 0; bool busy = false, next = false, fine = false; } spin;
static vector<std::pair<Box, int>> solids;
static Item *solidOf(int id) { for (auto &x : items) if (x->solid && x->id == id) return x.get(); return nullptr; }
static void lookAt(int id, bool fine) {
  Item *i = solidOf(id); if (!i) return; if (spin.busy) { spin.next = true; spin.fine = fine; return; } spin.busy = true;
  N.get("/made/view?file=" + enc(i->src) + "&turn=" + std::to_string((int)i->turn) + "&tilt=" + std::to_string((int)i->tilt) + "&fine=" + (fine ? "1" : "0"), [id](int c, const string &s) {
    spin.busy = false; if (Item *x = solidOf(id)) { Picture p; if (c == 200) p.src = C.decode(s); if (p.src) { x->fresh = x->fresh || x->pics.empty(); x->pics = {p}; } else if (x->pics.empty()) { x->k = Item::Note; x->solid = false; x->t = Text(L"This 3D model is no longer there.", Small); x->fresh = true; } }
    redraw(); if (spin.next) { spin.next = false; lookAt(id, spin.fine); } });
}
static void event(const J &e) {
  static const std::map<string, const wchar_t *> none; const string &t = e["type"].s; Item *cur = stream >= 0 ? items[stream].get() : nullptr;
  if (t == "text") {
    arrived++;
    if (!cur || cur->k != Item::Reply) { if (trim(e["text"].s).empty()) return; cur = &add(Item::Reply); stream = (int)items.size() - 1; }
    cur->src += e["text"].s; cur->fresh = true; cur->live = true;
  } else if (t == "thinking") {
    arrived++;
    if (!cur || cur->k != Item::Think) { cur = &add(Item::Think); stream = (int)items.size() - 1; }
    cur->src += e["text"].s; if (cur->open) cur->fresh = true;
  } else if (t == "takeback") {
    const string &s = e["text"].s;
    if (cur && (cur->k == Item::Reply || cur->k == Item::Think) && cur->src.size() >= s.size()) {
      cur->src.resize(cur->src.size() - s.size()); cur->fresh = true; cur->settled = cur->keep = 0; cur->blocks.clear();
      sel.t = nullptr; picks.clear(); hits.clear(); // they point into it
      if (trim(cur->src).empty() && stream == (int)items.size() - 1) { items.pop_back(); stream = -1; }
    }
  } else if (t == "reset") { items.clear(); hits.clear(); stream = tools = -1; follow = true; logS = {}; }
  else if (t == "chat" || t == "hello") {
    if (t == "chat") { openDirs.clear(); used = 0; speed.clear(); noPreview(); tab = 0; running = false; }
    else { running = (bool)e["running"]; lasting = (bool)e["persistent"]; if (lasting) persistent = true; }
    where(e["root"].s, e["vision"] ? ", image input on" : ""); soon();
  } else if (t == "user") { stream = tools = -1; follow = true; running = true; Item &i = add(Item::User, e["text"].s); i.t = Text(W(i.src)); for (auto &u : e["images"].a) { const size_t c = u.s.find(','); Picture p; p.src = C.decode(un64(u.s.substr(c + 1))); if (p.src) i.pics.push_back(p); } }
  else if (t == "batch") { stream = -1; add(Item::Tools); tools = (int)items.size() - 1; }
  else if (t == "tool" || t == "toolend") {
    if (tools < 0) { add(Item::Tools); tools = (int)items.size() - 1; }
    Item &i = *items[tools]; i.fresh = true; Tool *at = nullptr;
    if (t == "toolend") for (auto &x : i.tools) if (!x.state && x.name == e["name"].s && x.target == e["target"].s) { at = &x; break; }
    if (!at) { i.tools.emplace_back(); at = &i.tools.back(); at->name = e["name"].s; at->target = e["target"].s; }
    if (t == "toolend") {
      const bool ok = (bool)e["ok"]; at->state = ok ? 1 : 2; at->edit = ok && at->name == "edit_file";
      string brief = ok && string(" edit_file view_image screen_look screen_do ").find(" " + at->name + " ") != string::npos ? "" : e["brief"].s;
      if (brief == "1 matches") brief = "1 match"; if (brief == "1 lines") brief = "1 line";
      const double ms = e["ms"].n; const string time = U(ms < 1000 ? num(ms, 0) + L" ms" : num(ms / 1000) + L" s");
      at->note = brief.empty() ? time : ok ? brief + ", " + time : brief;
    }
  } else if (t == "output") {
    if (tools >= 0) for (auto &x : items[tools]->tools) if (x.state && !x.edit && !x.has && x.target == e["target"].s) { x.has = true; x.out = Text(W(e["output"].s), MonoSmall); break; }
  } else if (t == "diff") {
    Item &i = add(Item::Diff); i.path = e["path"].s; string s; bool first = true;
    for (auto &l : split(e["diff"].s, '\n')) { if (l == "@@") { if (!first) { s += "\n"; i.marks.push_back('@'); } first = false; continue; } first = false; i.marks.push_back(l.empty() ? ' ' : l[0]); i.plus += l[0] == '+'; i.minus += l[0] == '-'; s += l + "\n"; }
    while (!s.empty() && (s.back() == '\n' || s.back() == ' ')) s.pop_back();
    i.t = Text(W(s), MonoSmall); i.open = i.marks.size() <= 60;
  } else if (t == "made" && e["file"].s.find(".webm") != string::npos) { Item &i = add(Item::Note); i.src = "The clip " + e["file"].s + " is in the project and in your Pictures folder. It plays in a browser."; i.t = Text(W(i.src), Small);
  } else if (t == "made") {
    static int made = 0; Item &i = add(Item::Image); i.src = e["file"].s; const int id = i.id = --made; const bool video = e["kind"].s == "video"; follow = true; if (e["kind"].s == "3D") { i.solid = true; lookAt(id, true); return; }
    N.get("/made?file=" + enc(i.src), [id, video](int c, const string &s) { for (auto &x : items) if (x->k == Item::Image && x->id == id) { if (c == 200 && video && (x->clip = readClip(s))) play(x->clip); else if (c == 200 && !video) { Picture p; p.src = C.decode(s); if (p.src) x->pics = {p}; } if (!x->clip && x->pics.empty()) { x->k = Item::Note; x->t = Text(L"This " + wstring(video ? L"clip" : L"picture") + L" is no longer there.", Small); } x->fresh = true; redraw(); } });
  } else if (t == "image") {
    Item &i = add(Item::Image); i.path = e["path"].s; const int id = i.id = (int)GetTickCount();
    N.get("/file?path=" + enc(i.path), [id](int c, const string &s) { if (c == 200) for (auto &x : items) if (x->k == Item::Image && x->id == id) { Picture p; p.src = C.decode(s); if (p.src) x->pics = {p}; x->fresh = true; redraw(); } });
    openFile(i.path);
  } else if (t == "note") { Item &i = add(Item::Note, e["text"].s); i.t = Text(W(i.src), Small); }
  else if (t == "tune") { Item *i = nullptr; for (auto &x : items) if (x->k == Item::Note && x->live) i = x.get(); if (!i) i = &add(Item::Note); i->live = (bool)e["live"]; i->src = e["text"].s; i->t = Text(W(i->src), Small); i->fresh = true; }
  else if (t == "error") fault(e["text"].s);
  else if (t == "filled") used = e["tokens"].n;
  else if (t == "stats") { if (cur && cur->live) { cur->live = false; cur->fresh = true; } if (!e["agents"].has()) stream = -1; speed = U(num(e["tokensPerSec"].n, e["agents"].has() ? 0 : 1)) + " tok/s" + (e["agents"].has() ? " from " + std::to_string((int)e["agents"].n) + " agents" : ""); if (e["contextTokens"]) used = e["contextTokens"].n; }
  else if (t == "approval") { Item &i = add(Item::Ask, e["command"].s); i.id = (int)e["id"].n; i.path = e["reason"].s; i.t = Text(W(i.src), Mono); follow = true; FlashWindow(win, TRUE); }
  else if (t == "answered") { for (auto &x : items) if (x->k == Item::Ask && x->id == (int)e["id"].n) { x->k = Item::Note; x->src = (e["ok"] ? "Allowed: " : "Denied: ") + x->src; x->t = Text(W(x->src), Small); x->fresh = true; } }
  else if (t == "screen") fetch("/screen", screenState);
  else if (t == "busy") running = true;
  else if (t == "persistent") { lasting = (bool)e["on"]; if (lasting) persistent = true; }
  else if (t == "round") { stream = tools = -1; Item &i = add(Item::Round, e["text"].s); i.t = Text(W(i.src), SmallBold); }
  else if (t == "team") { stream = tools = -1; Item &i = add(Item::Team, std::to_string((long long)e["id"].n)); i.team = e["parts"]; }
  else if (t == "teamnow" || t == "teamend") { const string id = std::to_string((long long)e["id"].n); const auto put = [](J &p, const J &s) { const auto set = [&p](const char *k, const J &v) { for (auto &f : p.o) if (f.first == k) { f.second = v; return; } p.o.emplace_back(k, v); }; set("state", s["state"]); set("now", s["text"]); };
    for (auto &x : items) if (x->k == Item::Team && x->src == id) { if (t == "teamnow") { const size_t k = (size_t)e["i"].n; if (k < x->team.a.size()) put(x->team.a[k], e); } else for (size_t k = 0; k < x->team.a.size() && k < e["states"].a.size(); k++) put(x->team.a[k], e["states"].a[k]); } }
  else if (t == "saved") { Item &i = add(Item::Saved, e["text"].s); i.path = e["id"].s; i.t = Text(W(i.src), Small); }
  else if (t == "done") { if (cur && cur->live) { cur->live = false; cur->fresh = true; } if (running && GetForegroundWindow() != win) FlashWindow(win, TRUE); running = false; stream = tools = -1; soon(); }
  else if (t == "now") setNow(e["text"].s, e["part"].has() ? e["part"].n : -1);
  else if (t == "gone") { setNow(""); if (!updating) whereNote = ". Disconnected. Is tokencode still running?"; }
  if (t == "user" || t == "busy") undo = J();
  static bool awake = false; if (awake != running) { awake = running; SetThreadExecutionState(ES_CONTINUOUS | (awake ? ES_SYSTEM_REQUIRED : 0)); } // the computer does not go to sleep in the middle of a task
  if (t == "user" || t == "busy" || t == "done" || t == "hello" || t == "chat") setNow("");
}

// ---- pieces of the interface

static const char *I_PLUS = "M10 4v12M4 10h12", *I_X = "M5 5l10 10M15 5L5 15", *I_TRASH = "M4 6h12M8 6V4h4v2M6 6l.6 10h6.8L14 6", *I_CHEV = "M8 5l5 5-5 5", *I_OPEN = "M5 8l5 5 5-5", *I_OK = "M4 10.5l4 4 8-9", *I_UP = "M10 16V4M5 9l5-5 5 5", *I_DOWN = "M10 4v12M5 11l5 5 5-5",
  *I_STOP = "M5 5h10v10h-10z", *I_CLIP = "M5 4h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM4 14l4-4 3 3 2-2 3 3", *I_UNDO = "M7 4L3 8l4 4M3 8h9a4.5 4.5 0 0 1 0 9H8", *I_FOLDER = "M3 5.5A1.5 1.5 0 0 1 4.5 4H8l2 2h5.5A1.5 1.5 0 0 1 17 7.5v7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5z",
  *I_GLOBE = "M17 10a7 7 0 1 1-14 0a7 7 0 0 1 14 0M3 10h14M10 3c5 4.5 5 9.5 0 14M10 3c-5 4.5-5 9.5 0 14", *I_DOC = "M5 3h6l4 4v10H5zM11 3v4h4", *I_PANEL = "M5 4h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM12 4v12", *I_SWARM = "M10 3.5L12.5 5v3L10 9.5L7.5 8V5zM5.5 10.5L8 12v3l-2.5 1.5L3 15v-3zM14.5 10.5L17 12v3l-2.5 1.5L12 15v-3z", *I_ENDLESS = "M10 10C8.5 8 7.3 7 5.7 7a3 3 0 0 0 0 6c1.6 0 2.8-1 4.3-3c1.5-2 2.7-3 4.3-3a3 3 0 0 1 0 6c-1.6 0-2.8-1-4.3-3z", *I_GAUGE = "M3.5 15a7.5 7.5 0 1 1 13 0M10 11.5l3.5-4", *I_BOLT = "M11 2.5L4.5 11.5H10l-1 6 6.5-9H10z", *I_SHIELD = "M10 3L4 5v5c0 4 3 6 6 7 3-1 6-3 6-7V5zM7.5 10l2 2 3.5-4",
  *I_CUBE = "M10 3l6 3.5v7L10 17l-6-3.5v-7zM4 6.5l6 3.5 6-3.5M10 10v7", *I_SCREEN = "M4 3.5h12a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 12V5A1.5 1.5 0 0 1 4 3.5zM7 17h6M10 13.5V17", *I_COPY = "M7 7h9v10H7zM13 7V3H4v10h3", *I_FIND = "M14.5 9a5.5 5.5 0 1 1-11 0a5.5 5.5 0 0 1 11 0M13 13l4 4", *I_FIX = "M12.5 3.5a4 4 0 0 0-4 5.2L3 14.2 5.8 17l5.5-5.5a4 4 0 0 0 5.2-5L14 9l-3-3z";

static void icon(const char *d, float x, float y, UINT color, float s = 18) { C.shape(d, x, y, s, 20, color); }
/** Makes a place clickable. Returns whether the pointer or the keyboard is on it. */
static bool hit(const string &id, Box b, Fn run, const wchar_t *tip = L"") {
  if (C.mute) return false;
  const Box k = b.cut(C.clips.back()); if (k.w <= 0 || k.h <= 0) return false;
  hits.push_back({id, k, std::move(run), tip});
  if (kbd == id) C.edge({b.x - 2, b.y - 2, b.w + 4, b.h + 4}, C.c.amber, 9, 2);
  return hot == id || kbd == id;
}
enum Look { PLAIN, LINE, GO, BAD };
static float buttonW(const wstring &t, bool withIcon) { return (t.empty() ? 20 : C.width(t, SmallBold) + 24) + (withIcon ? (t.empty() ? 14 : 24) : 0); }
static void button(const string &id, Box b, const wstring &t, const char *ic, Look look, Fn run, const wchar_t *tip = L"", bool off = false, bool on = false) {
  // A greyed button that says why tells it at once when it is pressed.
  const bool over = (!off || *tip) && hit(id, b, off ? Fn([id] { hot = id; tipOn = true; }) : std::move(run), tip), h = over && !off; const Theme &c = C.c;
  if (look == GO) C.fill(b, c.accent, 8, off ? 0.35f : h ? 0.85f : 1); else if (look == LINE || on) { C.fill(b, h ? c.hover : on ? c.hover : c.raise, 8); C.edge(b, c.line, 8); } else if (h) C.fill(b, c.hover, 8);
  const UINT ink = look == GO ? c.on : off ? *tip ? (c.dim >> 1 & 0x7f7f7f) + (c.line >> 1 & 0x7f7f7f) : c.line : on ? c.accent : look == PLAIN && !h ? c.dim : c.ink;
  float x = b.x + 12; const float tw = t.empty() ? 0 : std::min(C.width(t, SmallBold), b.w - 24 - (ic ? 24 : 0)), all = tw + (ic ? 18 : 0) + (ic && tw ? 6 : 0);
  if (look != PLAIN || t.empty()) x = b.x + (b.w - all) / 2;
  if (ic) { icon(ic, x, b.y + (b.h - 18) / 2, ink); x += 24; }
  if (tw) C.label(t, {x, b.y, tw + 1, b.h}, ink, SmallBold);
}
/** Everything that is measured is shown in the bricks of the logo. */
static void bricks(Box b, int n, double part, UINT color) { const float w = (b.w - (n - 1) * 2) / n; const int on = part > 0 ? std::max(1, (int)std::lround(part * n)) : 0; for (int i = 0; i < n; i++) C.fill({b.x + i * (w + 2), b.y, w, b.h}, i < on ? color : C.c.line, 1.5f); }
static void scrollArea(Scroll &s, Box b, float content) {
  s.max = std::max(0.f, content - b.h); s.to = std::min(std::max(0.f, s.to), s.max); s.pos = std::min(std::max(0.f, s.pos), s.max);
  if (C.mute) return;
  scrolls.push_back({b, &s});
  if (s.max > 1) { const float h = std::max(30.f, b.h * b.h / content), y = b.y + (b.h - h) * s.pos / s.max; C.fill({b.x + b.w - 7, y, 4, h}, C.c.dim, 2, drag == &s ? 0.8f : 0.35f); }
}
/** Text that can be selected and copied, with links. Returns its height. */
static float words(Text &t, float x, float y, float w, UINT color) {
  C.fit(t, w); const Box b{x, y, w, t.h};
  if (C.seen(b)) {
    picks.push_back({&t, b.cut(C.clips.back())}); picks.back().box = b;
    if (sel.t == &t && sel.a != sel.b) {
      const UINT32 a = std::min(sel.a, sel.b), n = std::max(sel.a, sel.b) - a; UINT32 k = 0; t.l->HitTestTextRange(a, n, 0, 0, nullptr, 0, &k); vector<DWRITE_HIT_TEST_METRICS> m(k);
      if (k && SUCCEEDED(t.l->HitTestTextRange(a, n, 0, 0, m.data(), k, &k))) for (auto &r : m) C.fill({x + r.left, y + r.top, std::max(3.f, r.width), r.height}, C.c.accent, 0, 0.35f);
    }
    for (size_t i = 0; i < t.spans.size(); i++) if (t.spans[i].kind == 'a') {
      UINT32 k = 0; t.l->HitTestTextRange(t.spans[i].at, t.spans[i].n, 0, 0, nullptr, 0, &k); vector<DWRITE_HIT_TEST_METRICS> m(k); const string url = t.spans[i].url;
      if (k && SUCCEEDED(t.l->HitTestTextRange(t.spans[i].at, t.spans[i].n, 0, 0, m.data(), k, &k))) for (auto &r : m) hit("link" + url, {x + r.left, y + r.top, r.width, r.height}, [url] { ShellExecuteW(nullptr, L"open", W(url).c_str(), nullptr, nullptr, SW_SHOWNORMAL); });
    }
  }
  C.text(t, x, y, w, color); return t.h;
}
static float picture(Picture &p, float x, float y, float w, float most) {
  UINT pw = 1, ph = 1; if (!p.src) return 0; p.src->GetSize(&pw, &ph);
  const float k = std::min({1.f, w / pw, most / ph}); const Box b{x, y, pw * k, ph * k};
  if (C.seen(b)) { if (!p.bmp) C.rt->CreateBitmapFromWicBitmap(p.src.p, p.bmp.out()); if (p.bmp) { D2D1_RECT_F r = b; C.rt->DrawBitmap(p.bmp.p, &r, 1, D2D1_BITMAP_INTERPOLATION_MODE_LINEAR, nullptr); } }
  return ph * k;
}

// ---- the conversation

static const std::map<string, string> LABELS{{"read_file", "Read"}, {"edit_file", "Edit"}, {"search_code", "Search"}, {"run_shell", "Run"}, {"check_job", "Check job"}, {"outline", "Outline"}, {"list_files", "List files"}, {"view_image", "View image"}, {"make_media", "Make"}, {"search_web", "Search the web"}, {"read_page", "Read page"}, {"verify", "Check"}, {"screen_look", "Look at screen"}, {"screen_do", "Control"}, {"rough_cut", "Cut video"}};

static float codeBox(Text &t, const string &title, const string &id, float x, float y, float w, UINT ink) {
  const Theme &c = C.c; const bool head = !id.empty(); const float top = head ? 32 : 10; C.fit(t, w - 28); const Box b{x, y, w, t.h + top + 12};
  C.fill(b, c.soft, 10); C.edge(b, c.line, 10);
  if (head) { C.label(W(title), {x + 14, y, w - 100, 32}, c.dim, Small); const wstring s = t.s; button(id, {x + w - 74, y + 3, 70, 27}, L"Copy", nullptr, PLAIN, [s] { copyText(s); }); }
  words(t, x + 14, y + top, w - 28, ink); return b.h;
}
static float block(Block &b, const string &id, float x, float y, float w) {
  const Theme &c = C.c;
  switch (b.k) {
    case Block::Title: return 8 + words(b.t, x, y + 8, w, c.ink);
    case Block::Point: { const float d = 22.f + b.deep * 20; if (b.mark.s.empty()) C.fill({x + d - 15, y + 9.5f, 6, 6}, c.accent, 1.5f); else C.label(b.mark.s, {x, y, d - 6, 24}, c.accent, Body, 2); return words(b.t, x + d, y, w - d, c.ink); }
    case Block::Quote: { C.fit(b.t, w - 16); C.fill({x, y + 2, 3, b.t.h - 4}, c.line, 1.5f); return words(b.t, x + 16, y, w - 16, c.dim); }
    case Block::Code: return codeBox(b.t, b.lang.empty() ? "code" : b.lang, id, x, y, w, c.ink);
    case Block::Table: {
      size_t n = 1; for (auto &r : b.rows) n = std::max(n, r.size()); const float cw = w / n; float at = y;
      for (size_t i = 0; i < b.rows.size(); i++) { float h = 0; for (size_t j = 0; j < b.rows[i].size(); j++) h = std::max(h, words(b.rows[i][j], x + j * cw + 8, at + 6, cw - 16, c.ink)); at += h + 12; C.fill({x, at - 1, w, 1}, c.line); }
      return at - y;
    }
    default: return words(b.t, x, y, w, c.ink);
  }
}
static Row para(const wstring &s);
static void openAsk(string title, vector<Row> rows, string act, Fn run);
static float item(Item &i, int at, float x, float y, float w) {
  const Theme &c = C.c; const string id = std::to_string(at) + "-"; Item *me = &i; const auto flip = [me] { me->open = !me->open; me->fresh = true; follow = false; };
  switch (i.k) {
    case Item::User: {
      float h = 0; C.fit(i.t, w - 48); float pics = 0; C.mute = C.mute; for (auto &p : i.pics) { const bool m = C.mute; C.mute = true; pics += picture(p, 0, 0, w - 48, 220) + 10; C.mute = m; }
      h = i.t.h + pics + 28; C.fill({x, y, w, h}, c.raise, 12); C.fill({x + 14, y + 20, 9, 9}, c.amber, 2.5f);
      words(i.t, x + 36, y + 14, w - 48, c.ink); float py = y + 14 + i.t.h + 10; for (auto &p : i.pics) py += picture(p, x + 36, py, w - 48, 220) + 10;
      return h;
    }
    case Item::Reply: {
      if (i.fresh && i.settled + 0 <= i.src.size()) {
        const size_t cut = i.live ? settledEnd(i.src, i.settled) : i.src.size(); bool changed = i.live || i.settled < i.src.size();
        if (changed) { sel.t = nullptr; picks.clear(); i.blocks.resize(i.keep); if (cut > i.settled) { markdown(i.blocks, i.src.substr(i.settled, cut - i.settled)); i.keep = i.blocks.size(); i.settled = cut; } if (i.settled < i.src.size()) markdown(i.blocks, i.src.substr(i.settled)); }
      }
      float at2 = y; for (size_t k = 0; k < i.blocks.size(); k++) { if (k) at2 += i.blocks[k].k == Block::Point && i.blocks[k - 1].k == Block::Point ? 4 : 12; at2 += block(i.blocks[k], id + "code" + std::to_string(k), x, at2, w); }
      if (!i.live) { const string s = i.src; button(id + "copy", {x - 6, at2 + 6, 28, 26}, L"", I_COPY, PLAIN, [s] { copyText(W(s)); }, L"Copy this reply"); at2 += 30; }
      return at2 - y;
    }
    case Item::Think: {
      const bool h = hit(id + "think", {x - 6, y, 130, 28}, flip); if (h) C.fill({x - 6, y, 130, 28}, c.hover, 8);
      icon(i.open ? I_OPEN : I_CHEV, x, y + 5, c.dim); C.label(L"Thinking", {x + 24, y, 100, 28}, c.dim, Small);
      if (!i.open) return 28;
      if (i.t.s.size() != i.src.size() || i.fresh) { const wstring s = W(trim(i.src)); if (s != i.t.s) { sel.t = nullptr; picks.clear(); i.t = Text(s, Small); } }
      C.fit(i.t, w - 20); C.fill({x + 8, y + 34, 2, i.t.h}, c.line); return 38 + words(i.t, x + 24, y + 34, w - 24, c.dim);
    }
    case Item::Tools: {
      float at2 = y;
      for (size_t k = 0; k < i.tools.size(); k++) {
        Tool &t = i.tools[k]; const Box r{x - 6, at2, w + 12, 29}; const string tid = id + "tool" + std::to_string(k);
        if (t.has && hit(tid, r, [me, k] { if (k < me->tools.size()) { me->tools[k].open = !me->tools[k].open; me->fresh = true; follow = false; } })) C.fill(r, c.hover, 7);
        const UINT mark = t.state == 0 ? c.amber : t.state == 1 ? c.accent : c.bad; const bool lit = t.state || ticks % 4 < 2;
        C.fill({x, at2 + 10, 9, 9}, mark, 2.5f, lit ? 1 : 0.35f);
        auto l = LABELS.find(t.name); const float lw = C.label(W(l == LABELS.end() ? t.name : l->second), {x + 20, at2, 160, 29}, c.ink, SmallBold), nw = std::min(w * 0.45f, C.width(W(t.note), Small));
        C.label(W(t.note), {x + w - nw - 22, at2, nw + 1, 29}, t.state == 2 ? c.bad : c.dim, Small, 2); if (t.has) icon(t.open ? I_OPEN : I_CHEV, x + w - 17, at2 + 6, c.dim, 16);
        C.label(W(t.target), {x + 30 + lw, at2, std::max(10.f, w - lw - nw - 62), 29}, c.dim, MonoSmall);
        at2 += 29; if (t.has && t.open) { if (t.out.s.empty()) t.out.s = L"No output"; at2 += codeBox(t.out, "", "", x, at2 + 2, w, c.ink) + 8; }
      }
      return at2 - y;
    }
    case Item::Diff: {
      const bool h = hit(id + "diff", {x, y, w - 76, 36}, flip); const float all = i.open ? C.fit(i.t, w - 24).h + 48 : 36; C.fill({x, y, w, all}, c.soft, 10); if (h) C.fill({x, y, w, 36}, c.hover, 10); C.edge({x, y, w, all}, c.line, 10);
      icon(i.open ? I_OPEN : I_CHEV, x + 10, y + 9, c.dim); const float pw = C.label(W(i.path), {x + 34, y, w - 210, 36}, c.ink, MonoSmall);
      const float a = C.label(L"+" + std::to_wstring(i.plus), {x + 46 + pw, y, 60, 36}, c.good, SmallBold); if (i.minus) C.label(L"\x2212" + std::to_wstring(i.minus), {x + 54 + pw + a, y, 60, 36}, c.bad, SmallBold);
      const string p = i.path; button(id + "open", {x + w - 70, y + 4, 64, 28}, L"Open", nullptr, PLAIN, [p] { openFile(p); });
      if (i.open && !C.mute) { // the background of each line, wrapped or not
        UINT32 n = 0; i.t.l->GetLineMetrics(nullptr, 0, &n); vector<DWRITE_LINE_METRICS> m(n); i.t.l->GetLineMetrics(m.data(), n, &n); float ly = y + 40; size_t k = 0;
        for (auto &l : m) { const char kind = k < i.marks.size() ? i.marks[k] : ' '; if (kind == '+' || kind == '-') C.fill({x + 1, ly, w - 2, l.height}, kind == '+' ? c.goodbg : c.badbg); else if (kind == '@') C.fill({x + 12, ly + l.height / 2, w - 24, 1}, c.line); ly += l.height; if (l.newlineLength) k++; }
        words(i.t, x + 12, y + 40, w - 24, c.ink);
      }
      return all;
    }
    case Item::Error: { C.fit(i.t, w - 48); C.fill({x, y, w, i.t.h + 22}, c.badbg, 10); C.fill({x + 14, y + 18, 9, 9}, c.bad, 2.5f); words(i.t, x + 36, y + 11, w - 48, c.ink); return i.t.h + 22; }
    case Item::Round: { C.fit(i.t, w - 60); const float tw = std::min(w - 60, C.width(W(i.src), SmallBold)); words(i.t, x, y + 10, w - 60, c.dim); C.fill({x + tw + 14, y + 20, std::max(1.f, w - tw - 14), 1}, c.line); return i.t.h + 12; }
    case Item::Team: { // one line per agent
      const float h = 36.f * i.team.a.size(); C.fill({x, y, w, h}, c.raise, 12); C.edge({x, y, w, h}, c.line, 12); float y2 = y;
      for (auto &p : i.team.a) { const string s = p["state"].s; string files; for (auto &f : p["files"].a) files += (files.empty() ? "" : ", ") + f.s; if (y2 > y) C.fill({x + 1, y2, w - 2, 1}, c.line);
        C.fill({x + 14, y2 + 14, 9, 9}, s == "done" ? c.good : s == "failed" ? c.bad : running ? c.amber : c.line, 2.5f); C.label(W(p["title"].s), {x + 36, y2, 190, 36}, c.ink, SmallBold); string now = p["now"].s.empty() ? files : p["now"].s; for (char &k : now) if (k == '\n') k = ' '; C.label(W(now), {x + 236, y2, w - 250, 36}, c.dim, Small); y2 += 36; }
      return h;
    }
    case Item::Saved: {
      const float bw = buttonW(L"Go back to this", false) + 8; C.fit(i.t, w - bw - 16); const float h = std::max(34.f, i.t.h); words(i.t, x, y + (h - i.t.h) / 2, w - bw - 16, c.dim); const string v = i.path;
      if (!running) button(id + "back", {x + w - bw, y + (h - 32) / 2, bw, 32}, L"Go back to this", nullptr, LINE, [v] { openAsk("Go back to this version?", {para(L"The project's files become what they were then. How they are now is saved first, so you can return. Pictures and files over 1 MB stay as they are.")}, "Go back", [v] { N.send("/version", body({{"id", q(v)}}), orFault()); }); }); return h;
    }
    case Item::Ask: {
      C.fit(i.t, w - 60); const float h = i.t.h + 152; C.fill({x, y, w, h}, c.raise, 12); C.edge({x, y, w, h}, c.amber, 12, 1.5f);
      C.label(L"Allow this command?", {x + 18, y + 12, w - 36, 28}, c.ink, Bold); C.label(W("It was flagged: " + i.path), {x + 18, y + 38, w - 36, 22}, c.dim, Small);
      C.fill({x + 18, y + 68, w - 36, i.t.h + 20}, c.soft, 8); words(i.t, x + 30, y + 78, w - 60, c.ink); const int n = i.id; const float by = y + h - 50;
      auto answer = [n](bool ok) { return [n, ok] { N.send("/approve", body({{"id", std::to_string(n)}, {"ok", ok ? "true" : "false"}})); }; };
      button(id + "deny", {x + 18, by, 84, 34}, L"Deny", nullptr, GO, answer(false)); button(id + "allow", {x + 110, by, 84, 34}, L"Allow", nullptr, LINE, answer(true)); return h;
    }
    case Item::Image: if (!i.src.empty()) {
      const float h = i.pics.empty() ? 0 : picture(i.pics[0], x, y, w, 520); if (!h) return 0; const string f = i.src; const auto c2 = i.clip; UINT pw = 1, ph = 1; i.pics[0].src->GetSize(&pw, &ph);
      const Fn show = [f] { N.send("/made/show", body({{"file", q(f)}}), orFault()); }; if (i.solid) { solids.push_back({{x, y, pw * h / ph, h}, i.id}); hit(id + "img", {x, y, pw * h / ph, h}, [] {}); } else hit(id + "img", {x, y, pw * h / ph, h}, c2 ? Fn([c2] { play(c2); }) : show); float bx = x;
      if (c2) { button(id + "again", {bx, y + h + 8, 100, 32}, L"Play again", nullptr, LINE, [c2] { play(c2); }); bx += 108; } button(id + "show", {bx, y + h + 8, 130, 32}, L"Show in folder", nullptr, LINE, show); return h + 40;
    } else { const string p = i.path; const float h = i.pics.empty() ? 0 : picture(i.pics[0], x, y, w, 300); if (h) hit(id + "img", {x, y, w / 2, h}, [p] { openFile(p); }); return h; }
    default: { if (i.live) C.fill({x, y + 5, 9, 9}, c.amber, 2.5f, ticks % 4 < 2 ? 1 : 0.35f); return words(i.t, x + 20, y, w - 20, c.dim); }
  }
}
static void focusMsg() { kbd.clear(); SetFocus(msg); }
static void conversation(Box b) {
  const Theme &c = C.c; const float w = std::min(780.f, b.w - 56), x = b.x + (b.w - w) / 2; C.clip(b);
  if (items.empty()) {
    C.logo(b.x + b.w - 330, b.y + b.h - 380, 420, 0.07f); // large and quiet, cut by the edge
    const float y = b.y + std::max(24.f, b.h * 0.2f); Text t(W("What should tokencode do" + (project.empty() ? "" : " in " + project) + "?"), Big); C.fit(t, w); C.text(t, x, y, w, c.ink); float at = y + t.h + 26;
    struct { const char *ic; const wchar_t *label, *text; } s[] = {{I_FIND, L"Explain how this project is organised", L""}, {I_FIX, L"Run the tests and fix what fails", L""}, {I_DOC, L"Review a file for bugs", L"Review this file for bugs and fix them: "}};
    for (auto &k : s) { const Box r{x - 12, at, std::min(w, 420.f), 42}; const wstring text = *k.text ? k.text : k.label; const bool h = hit(U(k.label), r, [text] { setText(msg, text); focusMsg(); }); if (h) C.fill(r, c.hover, 10); icon(k.ic, x, at + 12, c.amber); C.label(k.label, {x + 32, at, r.w - 50, 42}, c.ink); at += 46; }
    C.unclip(); return;
  }
  float all = 20; for (size_t i = 0; i < items.size(); i++) { Item &t = *items[i]; if (t.fresh || t.w != w) { const bool m = C.mute; C.mute = true; t.h = item(t, (int)i, x, 0, w); C.mute = m; t.w = w; t.fresh = false; } all += t.h + 18; }
  logS.max = std::max(0.f, all - b.h); if (follow) logS.pos = logS.to = logS.max;
  logS.pos = std::min(logS.pos, logS.max); float y = b.y + 20 - logS.pos;
  for (size_t i = 0; i < items.size(); i++) { Item &t = *items[i]; if (y + t.h > b.y && y < b.y + b.h) item(t, (int)i, x, y, w); y += t.h + 18; }
  C.unclip(); scrollArea(logS, b, all);
  if (!follow && logS.max - logS.to > 80) button("latest", {b.x + b.w / 2 - 46, b.y + b.h - 44, 92, 32}, L"Latest", I_DOWN, LINE, [] { follow = true; });
}

// ---- dialogs

static void openAsk(string title, vector<Row> rows, string act, Fn run) { modal = ASK; modalS = {}; askTitle = std::move(title); askRows = std::move(rows); askDo = std::move(act); askRun = std::move(run); kbd.clear(); SetFocus(win); }
static Row para(const wstring &s) { Row r; r.t = Text(s, Small); return r; }
static Row tick(const wstring &s, bool on, const wstring &note = L"") { Row r; r.t = Text(s, Small); r.box = true; r.on = on; r.note = note; return r; }
static void close() { modal = NONE; hubTurn++; focusMsg(); redraw(); }

static void askPlan(size_t i) {
  Card &c = cards[i]; c.state = 1; string repos; for (auto &r : c.repos) repos += (repos.empty() ? "" : ",") + r; const int turn = hubTurn;
  N.get("/hub/plan?goal=" + goal + "&repos=" + enc(repos), [i, turn](int code, const string &s) {
    if (turn != hubTurn || i >= cards.size()) return;
    Card &c = cards[i]; c.state = 2; if (code == 200) c.plan = J::parse(s); else c.fault = code ? s : "tokencode does not answer.";
    if (!hubLazy && std::all_of(cards.begin(), cards.end(), [](const Card &k) { return k.state == 2; })) { // the best match goes first
      auto score = [](const Card &k) { const J &b = k.plan["best"]; return !b.has() || (k.plan["runs"].has() && !k.plan["runs"]) ? 0 : b["fit"]["score"].n + (b["engine"].s == "basalt" && (goal == "balanced" || goal == "speed") ? 1 : 0); };
      auto top = std::max_element(cards.begin(), cards.end(), [&](const Card &a, const Card &b) { return score(a) < score(b); });
      if (score(*top) > 0) { top->by += top->by.empty() ? "Best fit for this computer" : ". Best fit for this computer"; std::rotate(cards.begin(), top, top + 1); }
    }
    hits.clear(); redraw();
  });
}
static void showCards(vector<Card> list, bool lazy) { hubTurn++; cards = std::move(list); hubLazy = lazy; hubNote = cards.empty() ? "No GGUF models match that search." : ""; modalS = {}; if (!lazy) for (size_t i = 0; i < cards.size(); i++) askPlan(i); redraw(); }
static void findHub() {
  const string text = trim(U(fieldText["hub"]));
  if (text.empty()) { vector<Card> l; for (auto &m : hubInfo["featured"].a) { Card c; c.name = m["name"].s; c.by = m["by"].s; c.about = m["about"].s; for (auto &r : m["repos"].a) c.repos.push_back(r.s); l.push_back(c); } showCards(l, false); return; }
  const int turn = ++hubTurn; cards.clear(); hubNote = "Searching"; redraw();
  N.get("/hub/search?q=" + enc(text), [turn](int code, const string &s) {
    if (turn != hubTurn) return;
    if (code != 200) { hubNote = s; redraw(); return; }
    vector<Card> l; for (auto &m : J::parse(s).a) { Card c; c.name = m["id"].s; c.repos = {c.name}; c.about = U(num(m["downloads"].n, 0)) + " downloads"; l.push_back(c); } showCards(l, true);
  });
}
static void pollHub() { N.get("/hub/progress", [](int code, const string &s) { if (code != 200) return; canHub = true; hubProg = J::parse(s); const string &st = hubProg["state"].s; const bool live = st == "downloading" || st == "checking" || st == "setup" || st == "tuning"; if (hubBusy && !live) loadModels(); hubBusy = live; redraw(); }); }
static void openHub() {
  modal = HUB; modalS = {}; kbd.clear(); pollHub(); redraw();
  if (hubInfo.has()) { if (cards.empty()) findHub(); return; }
  hubNote = "Checking this computer";
  N.get("/hub/info", [](int code, const string &s) { if (code == 200) { hubInfo = J::parse(s); findHub(); } else hubNote = s; redraw(); });
}
static void download(const J &v) { N.send("/hub/download", body({{"repo", q(v["repo"].s)}, {"name", q(v["name"].s)}, {"goal", q(goal)}}), [](int code, const string &s) { if (code == 200) { hubBusy = true; pollHub(); } else { hubNote = s; fault(s); } }); }
static void openTune() {
  if (!running) fetch("/optimize", tune, [] {
    if (!tune.has() || running) return;
    vector<Row> r{para(L"tokencode loads the model several times and times different settings on this computer. Only settings that leave the answers as good are tried. It takes up to about 25 minutes, and you can stop it at any time. Close other programs first, and plug in a laptop.")};
    if (tune["download"]) r.push_back(para(L"First it downloads the llama.cpp made for NVIDIA cards (" + gb(tune["download"].n) + L"), once."));
    const size_t n = tune["others"].a.size(); if (n) r.push_back(tick(L"Also optimize " + (n == 1 ? wstring(L"the 1 other model") : L"the " + std::to_wstring(n) + L" other models") + L" not done yet, up to 25 minutes each", false));
    if (tune["last"]) r.push_back(para(L"Last time: " + W(tune["last"].s)));
    openAsk("Optimize " + tune["model"].s + " for speed?", r, "Optimize", [] { bool all = false; for (auto &x : askRows) all |= x.box && x.on; N.send("/optimize", body({{"all", all ? "true" : "false"}}), orFault()); });
  });
}
/** What the size in the field would mean for the loaded model. */
static void weigh() {
  const string t = trim(U(fieldText["size"])); const int turn = ++sizeTurn; sizeOk = false; sizeFind = 0;
  N.get(t.empty() ? "/context" : "/context?size=" + enc(t), [turn, t](int code, const string &s) {
    if (turn != sizeTurn || code != 200) return;
    sizes = J::parse(s); const J &v = sizes["verdict"]; sizeOk = sizes.has() && (t.empty() || v["context"].n > 0);
    sizeSay = Text(t.empty() ? L"tokencode picks the largest size that stays quick: " + kctx(sizes["auto"].n) + L" with the memory that was free at the last load." : W(v["text"].s), Small); redraw();
  });
}
static void openSize() {
  if (running) return;
  N.get("/context", [](int code, const string &s) {
    const J a = code == 200 ? J::parse(s) : J(); if (!a.has() || running) return;
    sizes = a; sizeAbout = Text(L"How much text " + W(a["model"].s) + L" can keep in mind: its instructions, files and the chat. Type any size. The model is loaded again with it, and your chat stays.", Small); sizeSay = Text(L"", Small);
    fieldText["size"] = a["chosen"].n ? kctx(a["chosen"].n) : L""; fieldUse.clear(); modal = CTX; kbd.clear(); weigh(); redraw();
  });
}
static void openBoost() {
  N.get("/boost", [](int code, const string &s) {
    if (code != 200) return fault(s);
    const J b = J::parse(s); if (!b.has()) return; std::set<string> chosen; for (auto &n : b["names"].a) chosen.insert(n.s);
    vector<Row> r{para(size(b["free"].n) + L" of " + size(b["total"].n) + L" is free. Models run faster with more.")}; auto names = std::make_shared<vector<string>>(); std::set<string> seen;
    for (auto &a : b["apps"].a) { r.push_back(tick(W(a["label"].s), chosen.empty() ? (bool)a["safe"] : chosen.count(a["name"].s) > 0, size(a["bytes"].n))); names->push_back(a["name"].s); seen.insert(a["name"].s); }
    r.push_back(para(names->empty() ? L"No programs that are safe to close are running." : L"Launchers and helpers are closed. Other programs are only asked to close, so they can offer to save your work."));
    if (b["game"]) r.push_back(para(L"A game is running, so game launchers are left alone."));
    r.push_back(tick(L"Close these every time a model loads", chosen.empty() || b["auto"]));
    auto kept = std::make_shared<vector<string>>(); for (auto &n : chosen) if (!seen.count(n)) kept->push_back(n); // choices that are not running now
    openAsk("Free up memory", r, "Close ticked programs", [names, kept] { string l; size_t k = 0; bool always = false; for (auto &x : askRows) if (x.box) { if (k < names->size()) { if (x.on) l += (l.empty() ? "" : ",") + q((*names)[k]); } else always = x.on; k++; } for (auto &n : *kept) l += (l.empty() ? "" : ",") + q(n); N.send("/boost", "{\"names\":[" + l + "],\"auto\":" + (always ? "true" : "false") + "}", orFault()); });
  });
}
static void loadBench() { fetch("/bench", bench, [] { if (!benchPicked && bench["models"].a.size() == 1) { const J &m = bench["models"].a[0]; benchPick.insert(m["engine"].s + "\n" + m["model"].s); } benchPicked = true; }); }

static bool checkbox(const string &id, Box b, const wstring &t, const wstring &note, bool on, Fn run) {
  const Theme &c = C.c; if (hit(id, {b.x - 8, b.y, b.w + 16, b.h}, std::move(run))) C.fill({b.x - 8, b.y, b.w + 16, b.h}, c.hover, 8);
  const Box k{b.x, b.y + (b.h - 18) / 2, 18, 18}; C.fill(k, on ? c.accent : c.page, 5); if (!on) C.edge(k, c.dim, 5, 1.5f); else icon(I_OK, k.x + 2, k.y + 2, c.on, 14);
  const float nw = note.empty() ? 0 : C.label(note, {b.x + b.w - 120, b.y, 120, b.h}, c.dim, Small, 2); C.label(t, {b.x + 30, b.y, b.w - 40 - nw, b.h}, c.ink, Small); return on;
}
static void drawCard(size_t i, float x, float &y, float w) {
  const Theme &c = C.c; Card &m = cards[i]; const J &p = m.plan, &b = p["best"]; const bool runs = !p["runs"].has() || p["runs"], can = m.state == 2 && b.has() && runs; const float y0 = y; const string id = "card" + std::to_string(i);
  if (hubLazy && m.state == 0 && C.seen({x, y, w, 60})) askPlan(i);
  y += 14; const float nw = C.label(W(m.name), {x + 18, y, w - 170, 26}, c.ink, Bold); C.label(W(m.by), {x + 30 + nw, y, std::max(1.f, w - nw - 180), 26}, c.amber, Small);
  if (can) { const J v = b; button(id + "get", {x + w - 122, y, 106, 34}, L"Download", nullptr, GO, [v] { download(v); }, L"", hubBusy); }
  y += 27; C.label(W(m.about), {x + 18, y, w - 160, 20}, c.dim, Small); y += 26;
  if (m.state < 2) C.label(L"Finding the best variant", {x + 18, y, w - 36, 22}, c.dim, Small);
  else if (!m.fault.empty()) C.label(W(m.fault), {x + 18, y, w - 36, 22}, c.bad, Small);
  else if (!runs) C.label(W("The installed llama.cpp cannot run this kind of model (" + p["arch"].s + ") yet."), {x + 18, y, w - 36, 22}, c.bad, Small);
  else if (!b.has()) C.label(L"Too large for this computer. The smallest variant needs about " + gb(p["choices"].a.empty() ? 0 : p["choices"].a[0]["needs"].n) + L" of memory.", {x + 18, y, w - 36, 22}, c.bad, Small);
  else {
    const bool own = b["engine"].s == "basalt"; wstring t = W(b["name"].s) + L"   " + gb(b["bytes"].n) + L"   " + kctx(b["fit"]["context"].n) + L" context   " + (own ? L"Basalt" : L"about " + num(b["fit"]["speed"].n, 0) + L" tokens/s") + (p["vision"] ? L"   reads images" : L"");
    C.label(t, {x + 18, y, w - 36, 22}, c.ink, MonoSmall);
    vector<const J *> fits; for (auto &k : p["choices"].a) if (k["fit"].has()) fits.push_back(&k);
    if (fits.size() > 1) {
      y += 26; const Box r{x + 12, y, 200, 26}; if (hit(id + "more", r, [i] { if (i < cards.size()) cards[i].open = !cards[i].open; })) C.fill(r, c.hover, 7); icon(m.open ? I_OPEN : I_CHEV, x + 16, y + 4, c.dim); C.label(L"Choose another variant", {x + 38, y, 180, 26}, c.dim, Small);
      if (m.open) for (size_t k = 0; k < fits.size(); k++) { y += 28; const J v = *fits[k]; const Box l{x + 12, y, w - 24, 28}; if (hit(id + "v" + std::to_string(k), l, [v] { if (!hubBusy) download(v); }, L"Download this variant")) C.fill(l, c.hover, 7); C.label(W(v["name"].s), {x + 38, y, w - 330, 28}, c.ink, MonoSmall); C.label(gb(v["bytes"].n), {x + w - 280, y, 76, 28}, c.dim, Small, 2); C.label(kctx(v["fit"]["context"].n), {x + w - 200, y, 60, 28}, c.dim, Small, 2); C.label(v["engine"].s == "basalt" ? L"Basalt" : L"~" + num(v["fit"]["speed"].n, 0) + L" tok/s", {x + w - 130, y, 106, 28}, c.dim, Small, 2); }
    }
  }
  y += 36; C.edge({x, y0, w, y - y0}, c.line, 12); y += 12;
}
static void useStart(int code, const string &s) { if (code != 200) return fault(code ? s : "tokencode does not answer."); const J a = J::parse(s); if (a["engine"].has()) N.send("/model", body({{"engine", q(a["engine"].s)}, {"model", q(a["model"].s)}}), orFault()); }
/** Windows' own folder dialog, opened by this window itself. The server's one starts PowerShell first, which takes seconds while a model fills the memory. */
static void addFolder() {
  Ref<IFileOpenDialog> d; Ref<IShellItem> item; DWORD o = 0; PWSTR p = nullptr;
  const auto add = [](const string &path) { N.send("/project/add", body({{"path", q(path)}}), [](int code, const string &s) { if (code != 200) return fault(code ? s : "tokencode does not answer."); fetch("/chats", chats); }); };
  if (FAILED(CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER, IID_IFileOpenDialog, (void **)d.out()))) return add("");
  d->GetOptions(&o); d->SetOptions(o | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR); d->SetTitle(L"Choose the project folder"); d->SetOkButtonLabel(L"Add project");
  const HRESULT r = d->Show(win); focusMsg(); if (r == HRESULT_FROM_WIN32(ERROR_CANCELLED)) return; if (FAILED(r)) return add("");
  if (FAILED(d->GetResult(item.out())) || FAILED(item->GetDisplayName(SIGDN_FILESYSPATH, &p))) return fault("That folder cannot be used as a project.");
  const string path = U(p); CoTaskMemFree(p); add(path);
}
static void addStart() {
  wchar_t f[2048] = L""; OPENFILENAMEW o{}; o.lStructSize = sizeof o; o.hwndOwner = win; o.lpstrFilter = L"Start files\0*.bat;*.cmd\0"; o.lpstrFile = f; o.nMaxFile = 2048; o.Flags = OFN_FILEMUSTEXIST | OFN_NOCHANGEDIR;
  if (!GetOpenFileNameW(&o)) return; close();
  N.send("/launcher/add", body({{"path", q(U(f))}}), useStart);
}
static float thinkAt = 0;
static wstring capital(const string &s) { wstring t = W(s); if (!t.empty()) t[0] = (wchar_t)towupper(t[0]); return t; }
static void drawModal(float W0, float H0) {
  const Theme &c = C.c; hits.clear(); scrolls.clear(); picks.clear(); C.fill({0, 0, W0, H0}, 0x05070d, 0, 0.6f);
  if (modal == THINK) { // a small menu above its button, one level per line
    const J &levels = engines["think"]["levels"]; const string now = engines["think"]["level"].s; hit("shade", {0, 0, W0, H0}, close);
    const float w = 440, h = 62 + 46.f * levels.a.size(); const Box b{std::min(std::max(20.f, thinkAt - 200), W0 - w - 20), std::max(20.f, H0 - 76 - h), w, h}; C.fill(b, c.raise, 12); C.edge(b, c.line, 12); float y = b.y + 8;
    for (auto &l : levels.a) { const string name = l["name"].s; const bool on = name == now; const Box r{b.x + 8, y, w - 16, 46};
      if (hit("think" + name, r, [name] { close(); N.send("/thinking", body({{"level", q(name)}}), [](int code, const string &s) { if (code != 200) fault(s); loadModels(); }); })) C.fill(r, c.hover, 8);
      if (on) C.fill({b.x + 16, y + 17, 9, 9}, c.accent, 2.5f);
      C.label(capital(name), {b.x + 36, y + 3, w - 60, 21}, c.ink, on ? SmallBold : Small); C.label(W(l["about"].s), {b.x + 36, y + 22, w - 60, 19}, c.dim, Small); y += 46; }
    C.fill({b.x + 12, y + 5, w - 24, 1}, c.line); C.label(L"After a change the model may read the chat again, once.", {b.x + 16, y + 10, w - 32, 32}, c.dim, Small); return; }
  if (modal == MENU) { hit("shade", {0, 0, W0, H0}, close); float all = 100 + 34 * engines["get"].a.size(); for (auto &e : engines["list"].a) all += 30 + 34 * e["models"].a.size();
    const float h = std::min(all, H0 - 160); const Box b{std::max(20.f, msgBox.x + msgBox.w - 420), H0 - 76 - h, 440, h}; C.fill(b, c.raise, 12); C.edge(b, c.line, 12); C.clip(b.pad(2)); float y = b.y + 6 - menuS.pos;
    for (auto &e : engines["list"].a) { const string en = e["name"].s; C.label(W(en + (e["models"].has() ? "" : " (not running)")), {b.x + 16, y, 400, 30}, c.dim, SmallBold); y += 30;
      for (auto &m : e["models"].a) { const string mn = m.s; const bool on = en == engines["engine"].s && mn == engines["model"].s; const Box r{b.x + 8, y, b.w - 20, 34}; if (hit("m" + en + mn, r, [en, mn] { close(); N.send("/model", body({{"engine", q(en)}, {"model", q(mn)}}), orFault()); })) C.fill(r, c.hover, 8); if (on) C.fill({b.x + 16, y + 13, 9, 9}, c.accent, 2.5f); const string by = e["uses"][mn.c_str()].s; const wstring tag = by.empty() ? L"" : L"runs " + W(by); const float tw = by.empty() ? 0 : std::min(170.f, C.width(tag, Small) + 2);
        C.label(W(mn), {b.x + 36, y, r.w - 40 - (tw ? tw + 40 : 0), 34}, c.ink, on ? SmallBold : Small);
        if (tw) { C.label(tag, {r.x + r.w - tw - 34, y, tw, 34}, c.dim, Small); button("off" + mn, {r.x + r.w - 32, y + 4, 28, 26}, L"", I_X, PLAIN, [mn] { N.send("/launcher/off", body({{"model", q(mn)}}), [](int, const string &) { loadModels(); }); }, L"Use tokencode's own settings for this model"); }
        y += 34; } }
    C.fill({b.x + 12, y + 7, b.w - 24, 1}, c.line);
    for (auto &g : engines["get"].a) { const J v = g; if (!v["runs"]) { icon(I_DOWN, b.x + 20, y + 22, c.dim); C.label(W(v["label"].s) + L": needs a newer llama.cpp", {b.x + 44, y + 14, b.w - 60, 34}, c.dim, Small); y += 34; continue; } button("get" + v["name"].s, {b.x + 8, y + 14, b.w - 20, 34}, L"Download " + W(v["label"].s) + L" (" + gb(v["bytes"].n) + L")", I_DOWN, PLAIN, [v] { close(); openHub(); download(v); }, L"One click: it downloads, loads and finds its quickest settings."); y += 34; } button("copyrun", {b.x + 8, y + 14, b.w - 20, 34}, L"Copy settings from running llama.cpp", I_COPY, PLAIN, [] { close(); N.send("/launcher/copy", "{}", useStart); }, L"Start your own launcher first. tokencode keeps its exact command and runs it from then on."); button("addbat", {b.x + 8, y + 50, b.w - 20, 34}, L"Add your own start file (.bat)", I_PLUS, PLAIN, addStart, L"Choose a file that starts llama-server. It runs exactly as you wrote it.");
    C.unclip(); scrollArea(menuS, b, all); return; }
  const float w = std::min(modal == HUB ? 860.f : modal == BENCH ? 760.f : 620.f, W0 - 40); const bool big = modal == HUB || modal == BENCH; float ask = 0;
  if (modal == ASK) { ask = 140; for (auto &r : askRows) ask += r.box ? 34 : C.fit(r.t, w - 56).h + 12; } if (modal == CHECK) ask = 210; if (modal == CTX) ask = 64 + C.fit(sizeAbout, w - 56).h + 196 + std::max(64.f, C.fit(sizeSay, w - 76).h);
  static float benchH = 400; const float h = std::min(modal == BENCH ? std::max(360.f, benchH) : modal == HUB ? H0 - 60 : ask, H0 - (big ? 60 : 40)); const Box b{(W0 - w) / 2, (H0 - h) / 2, w, h}; C.fill(b, c.page, 16); C.edge(b, c.line, 16); const float x = b.x + 28, iw = w - 56;
  C.label(modal == HUB ? L"Models" : modal == BENCH ? L"Benchmark" : modal == CHECK ? L"Check after edits" : modal == CTX ? L"Context size" : W(askTitle), {x, b.y + 20, iw - 40, 32}, c.ink, Head);
  button("close", {b.x + w - 52, b.y + 18, 34, 34}, L"", I_X, PLAIN, close, L"Close (Esc)");
  if (modal == ASK) {
    const Box in{b.x, b.y + 64, w, h - 64 - 70}; C.clip(in); float y = in.y - modalS.pos, y0 = y;
    for (size_t i = 0; i < askRows.size(); i++) { Row &r = askRows[i]; if (r.box) { checkbox("row" + std::to_string(i), {x, y, iw, 34}, r.t.s, r.note, r.on, [i] { if (i < askRows.size()) askRows[i].on = !askRows[i].on; }); y += 34; } else { C.text(r.t, x, y, iw, c.dim); y += r.t.h + 12; } }
    C.unclip(); scrollArea(modalS, in, y - y0); const wstring go = W(askDo); const float gw = buttonW(go, false) + 12;
    button("yes", {b.x + w - 28 - gw, b.y + h - 56, gw, 36}, go, nullptr, GO, [] { Fn f = askRun; close(); if (f) f(); }); button("no", {b.x + w - 38 - gw - 90, b.y + h - 56, 90, 36}, L"Cancel", nullptr, LINE, close);
  } else if (modal == CHECK) {
    C.label(L"tokencode runs this command after it edits files, and fixes what it reports.", {x, b.y + 62, iw, 22}, c.dim, Small); fieldBox = {x, b.y + 94, iw, 38}; fieldShow = true;
    button("save", {b.x + w - 28 - 84, b.y + h - 56, 84, 36}, L"Save", nullptr, GO, [] { const string v = trim(U(textOf(field))); N.send("/verify", body({{"command", q(v)}}), [](int code, const string &s) { if (code != 200) fault(s); fetch("/verify", check); }); close(); });
  } else if (modal == CTX) {
    float y = b.y + 62; C.text(sizeAbout, x, y, iw, c.dim); y += sizeAbout.h + 12; fieldBox = {x, y, iw, 38}; fieldShow = true; y += 48; float cx = x;
    const auto chip = [&](const char *id, const wstring &t, const wstring &v) { const float cw = buttonW(t, false); if (cx + cw > x + iw) return; button(id, {cx, y, cw, 30}, t, nullptr, LINE, [v] { fieldText["size"] = v; setText(field, v); SetFocus(field); weigh(); }); cx += cw + 8; };
    chip("size0", L"Automatic", L""); for (int n : {32, 64, 128, 240}) if (n * 1024 <= sizes["top"].n) chip(("size" + std::to_string(n)).c_str(), std::to_wstring(n) + L"k", std::to_wstring(n) + L"k"); chip("sizemax", L"Most that fits, " + kctx(sizes["most"].n), kctx(sizes["most"].n)); y += 44;
    const string &level = sizes["verdict"]["level"].s; C.fill({x, y + 5, 9, 9}, level == "bad" ? c.bad : level == "slow" ? c.amber : c.accent, 2.5f); C.text(sizeSay, x + 20, y, iw - 20, c.ink);
    button("save", {b.x + w - 28 - 120, b.y + h - 56, 120, 36}, L"Use this size", nullptr, GO, [] { const string v = trim(U(textOf(field))); close(); N.send("/context", body({{"size", q(v)}}), orFault()); }, L"", !sizeOk);
  } else if (modal == HUB) {
    float y = b.y + 62; const J &m = hubInfo["machine"];
    if (m.has()) { wstring g; double mem = 0; for (auto &k : m["gpus"].a) { g += (g.empty() ? L"" : L", ") + W(k["name"].s); mem += k["bytes"].n; } C.label((g.empty() ? L"No graphics card found" : g + (m["unified"] ? L"" : L", " + gib(mem))) + L"   " + W(m["cpu"].s) + L"   " + gib(m["ram"].n) + L" memory   " + gb(m["disk"].n) + L" free disk", {x, y, iw, 20}, c.dim, Small); y += 22; C.label(W(m["why"].s), {x, y, iw, 20}, c.dim, Small); y += 30; }
    const float gw = 4 * 86; fieldBox = {x, y, iw - gw - 12, 38}; fieldShow = true; float gx = x + iw - gw; for (const char *k : {"balanced", "accuracy", "speed", "context"}) { const string id = k; wstring t = W(id); t[0] = towupper(t[0]); button("goal" + id, {gx, y, 84, 38}, t, nullptr, PLAIN, [id] { goal = id; findHub(); }, L"What matters most", false, goal == id); gx += 86; } y += 50;
    const string &st = hubProg["state"].s; const float foot = hubBusy || st == "failed" ? 58 : 14; const Box in{b.x, y, w, b.y + h - y - foot}; C.clip(in); float cy = y + 2 - modalS.pos, c0 = cy; if (!hubNote.empty()) { C.label(W(hubNote), {x, cy + 20, iw, 30}, c.dim, Small, 1); cy += 60; }
    for (size_t i = 0; i < cards.size(); i++) drawCard(i, x, cy, iw);
    C.unclip(); scrollArea(modalS, in, cy - c0);
    if (foot > 20) { const J &p = hubProg; const double left = p["perSecond"] ? (p["total"].n - p["done"].n) / p["perSecond"].n : 0; wstring t = st == "downloading" ? L"Downloading " + W(p["name"].s) + L": " + gb(p["done"].n) + L" of " + gb(p["total"].n) + (left ? L", " + (left > 90 ? num(left / 60, 0) + L" min left" : num(left, 0) + L" s left") : L"") : st == "checking" ? L"Checking the part already downloaded" : st == "setup" ? L"Setting up Basalt" : st == "tuning" ? L"Working out the best settings" : W(p["message"].s);
      const float fy = b.y + h - 50; C.label(t, {x, fy, iw - 90, 22}, st == "failed" ? c.bad : c.ink, Small); if (hubBusy) { bricks({x, fy + 26, iw - 100, 8}, 48, p["total"] ? p["done"].n / p["total"].n : 0, c.accent); button("hubstop", {x + iw - 80, fy, 80, 34}, L"Stop", nullptr, LINE, [] { N.send("/hub/cancel"); }); } }
  } else {
    const J &p = bench["progress"]; const Box in{b.x, b.y + 64, w, h - 64 - 74}; C.clip(in); float y = in.y - modalS.pos, y0 = y;
    Text t(L"Each model gets the same " + std::to_wstring(bench["tasks"].a.size()) + L" coding tasks and a speed test. Hidden checks grade the code, not the model. The code it writes runs on this computer, in a temporary folder.", Small); C.fit(t, iw); C.text(t, x, y, iw, c.dim); y += t.h + 14;
    if (!p.has()) { C.label(L"Models to test", {x, y, iw, 28}, c.ink, Bold); y += 32; for (auto &m : bench["models"].a) { const string k = m["engine"].s + "\n" + m["model"].s; checkbox("b" + k, {x, y, iw, 34}, W(m["model"].s), W(m["engine"].s), benchPick.count(k) > 0, [k] { if (!benchPick.erase(k)) benchPick.insert(k); }); y += 34; } if (bench["models"].a.empty()) { C.label(L"No models yet. Get one with the cube button next to the model menu.", {x, y, iw, 28}, c.dim, Small); y += 30; } y += 12; }
    if (!bench["results"].a.empty()) { C.label(L"Results", {x, y, iw, 28}, c.ink, Bold); const wchar_t *head[] = {L"Solved", L"Time", L"Code tok/s", L"Text tok/s"}; for (int i = 0; i < 4; i++) C.label(head[i], {x + iw - 380 + i * 90, y, 84, 28}, c.dim, Small, 2); y += 30;
      for (auto &r : bench["results"].a) { const string k = r["engine"].s + "\n" + r["model"].s; const bool open = benchOpen.count(k) > 0; if (hit("r" + k, {x - 8, y, iw + 16, 48}, [k] { if (!benchOpen.erase(k)) benchOpen.insert(k); })) C.fill({x - 8, y, iw + 16, 48}, c.hover, 8);
        C.label(W(r["model"].s), {x, y + 4, iw - 390, 22}, c.ink, SmallBold); C.label(W(r["engine"].s) + (r["context"] ? L", " + kctx(r["context"].n) + L" context" : L""), {x, y + 24, iw - 390, 20}, c.dim, Small); vector<wstring> v = r["error"] ? vector<wstring>{L"Failed"} : vector<wstring>{num(r["passed"].n, 0) + L" of " + num(r["total"].n, 0), secs(r["ms"].n), num(r["code"].n), num(r["text"].n)}; for (size_t i = 0; i < v.size(); i++) C.label(v[i], {x + iw - 380 + i * 90, y, 84, 48}, i ? c.ink : c.accent, i ? Small : SmallBold, 2); icon(open ? I_OPEN : I_CHEV, x + iw - 14, y + 16, c.dim, 16); y += 50;
        if (open) { if (r["error"]) { C.label(W(r["error"].s), {x, y, iw, 24}, c.bad, Small); y += 26; } for (auto &k2 : r["tasks"].a) { icon(k2["ok"] ? I_OK : I_X, x, y + 4, k2["ok"] ? c.good : c.bad, 16); C.label(W(k2["name"].s), {x + 26, y, 250, 24}, c.ink, Small); C.label(W(k2["note"].s), {x + 280, y, std::max(1.f, iw - 370), 24}, c.dim, Small); C.label(secs(k2["ms"].n), {x + iw - 84, y, 84, 24}, c.dim, Small, 2); y += 25; } y += 8; } } }
    C.unclip(); scrollArea(modalS, in, y - y0); if (benchH != y - y0 + 150) { benchH = y - y0 + 150; redraw(); } const float fy = b.y + h - 58; const wstring note = p.has() ? W(p["model"].s + ": " + p["step"].s) : bench["note"] ? W(bench["note"].s) : bench["busy"] ? L"Wait for the current task to finish." : L"Slow models can take an hour or more.";
    C.label(note, {x, fy, iw - 150, p.has() ? 22.f : 36.f}, c.dim, Small); if (p.has()) bricks({x, fy + 26, iw - 110, 8}, 48, p["done"].n / std::max(1.0, p["total"].n), c.accent);
    if (p.has()) button("benchstop", {x + iw - 90, fy, 90, 36}, L"Stop", nullptr, LINE, [] { N.send("/cancel"); });
    else button("benchgo", {x + iw - 130, fy, 130, 36}, L"Start", I_GAUGE, GO, [] { string l; for (auto &k : benchPick) { const size_t i = k.find('\n'); l += (l.empty() ? "" : ",") + body({{"engine", q(k.substr(0, i))}, {"model", q(k.substr(i + 1))}}); } N.send("/bench", "{\"models\":[" + l + "]}", [](int code, const string &s) { if (code != 200) fault(s); loadBench(); }); }, L"", bench["busy"] || benchPick.empty());
  }
}

// ---- the whole window

static void sidebar(Box b) {
  const Theme &c = C.c; C.fill(b, c.side); C.logo(b.x + 16, b.y + 15, 28); C.label(L"tokencode", {b.x + 52, b.y + 12, 180, 34}, c.ink, Head);
  button("new", {b.x + 12, b.y + 58, b.w - 24, 38}, L"New chat", I_PLUS, LINE, [] { chatPost("/chat/new", body({{"root", q(root)}})); focusMsg(); }, L"New chat (Ctrl+N)");
  const float rows = 2 + (engines["web"].has() ? 1 : 0) + (canBoost ? 1 : 0) + (update.has() ? 1 : 0), meters = load.has() ? (load["graphics"].has() ? 78.f : 44.f) : 0, foot = rows * 36 + 16 + meters; const Box in{b.x, b.y + 106, b.w, b.h - 106 - foot};
  C.clip(in); float y = in.y - sideS.pos; const float y0 = y;
  for (auto &p : chats["projects"].a) {
    const string r = p["root"].s; const Box h{b.x + 8, y, b.w - 16, 32}; const auto start = [r] { chatPost("/chat/new", body({{"root", q(r)}})); focusMsg(); };
    if (hit("p" + r, h, start, L"New chat in this project")) { C.fill(h, c.hover, 8); icon(I_PLUS, h.x + h.w - 26, y + 8, c.ink, 16); } C.label(W(base(r)), {b.x + 18, y, b.w - 60, 32}, c.dim, SmallBold); y += 33; size_t n = 0;
    for (auto &k : p["chats"].a) { if (++n > 15) break; const string id = k["id"].s, title = k["title"].s; const bool on = id == chats["current"].s; const Box l{b.x + 8, y, b.w - 16, 32}; const bool over = mx >= l.x && mx < l.x + l.w && my >= l.y && my < l.y + l.h; const bool hh = hit("c" + id, l, [id] { chatPost("/chat/open", body({{"id", q(id)}})); });
      if (on || hh || over) C.fill(l, c.hover, 8); if (on) C.fill({l.x + 4, y + 12, 8, 8}, c.accent, 2); C.label(W(title), {b.x + 26, y, b.w - (over ? 74 : 44), 32}, c.ink, on ? SmallBold : Small);
      if (over) button("d" + id, {l.x + l.w - 30, y + 2, 28, 28}, L"", I_TRASH, PLAIN, [id, title] { openAsk("Delete this chat?", {para(L"\x201c" + W(title) + L"\x201d will be removed. Project files are not touched.")}, "Delete chat", [id] { chatPost("/chat/delete", body({{"id", q(id)}})); }); }, L"Delete chat"); y += 33; }
    if (!n) { C.label(L"No chats yet", {b.x + 26, y, b.w - 40, 26}, c.dim, Small); y += 28; } y += 12;
  }
  C.unclip(); scrollArea(sideS, in, y - y0); y = b.y + b.h - foot; C.fill({b.x + 16, y, b.w - 32, 1}, c.line); y += 10;
  for (const char *k : {"memory", "graphics"}) if (load[k].has()) { const J &m = load[k]; const double part = m["used"].n / std::max(1.0, m["total"].n); C.label(k[0] == 'm' ? L"Memory" : L"Graphics", {b.x + 20, y, 100, 18}, c.dim, Small); C.label(num(m["used"].n / 1073741824) + L" of " + gib(m["total"].n), {b.x + b.w - 130, y, 110, 18}, c.dim, Small, 2); bricks({b.x + 20, y + 21, b.w - 40, 6}, 24, part, part > 0.94 ? c.bad : k[0] == 'm' ? c.accent : c.amber); y += 34; }
  const auto row = [&](const char *id, const wstring &t, const char *ic, Fn f, bool go = false, bool off = false) { button(id, {b.x + 10, y, b.w - 20, 34}, t, ic, go ? GO : PLAIN, std::move(f), L"", off); y += 36; };
  row("bench", L"Benchmark", I_GAUGE, [] { modal = BENCH; modalS = {}; kbd.clear(); SetFocus(win); loadBench(); }); if (canBoost) row("boost", L"Free up memory", I_BOLT, openBoost);
  if (engines["web"].has()) { const bool on = (bool)engines["web"]["on"]; button("web", {b.x + 10, y, b.w - 20, 34}, L"Web search", I_GLOBE, PLAIN, [on] { N.send("/web", body({{"on", on ? "false" : "true"}}), [](int code, const string &s) { if (code != 200) fault(s); loadModels(); }); }, L"Lets the model look things up on the internet, with Parallel or Exa. Only search words and the addresses of pages go out."); C.label(on ? L"On" : L"Off", {b.x + 20, y, b.w - 42, 34}, on ? c.accent : c.dim, on ? SmallBold : Small, 2); y += 36; }
  row("folder", L"Add project", I_FOLDER, addFolder);
  if (update.has()) { const bool rdy = (bool)update["ready"]; const wstring t = rdy ? L"Update to " + W(update["ready"].s) : update["part"].has() ? L"Downloading update, " + num(std::floor(update["part"].n * 100), 0) + L"%" : update["busy"] ? L"Checking for updates" : updateAsked ? (update["error"] ? L"Update check failed" : L"Up to date, " + W(update["version"].s)) : L"Check for updates, " + W(update["version"].s);
    row("update", t, I_DOWN, [rdy] { if (!rdy) { N.send("/update/check", "{}", [](int code, const string &s) { if (code != 200) fault(s); else { updateAsked = true; loadUpdate(); } }); return; }
      openAsk("Update tokencode now?", {para(L"It closes, installs the new version and opens again by itself. Your chats and models stay.")}, "Update", [] { N.send("/update", "{}", [](int code, const string &s) { if (code != 200) return fault(s); updating = true; N.quiet = true; whereNote = ". Updating. tokencode opens again by itself."; redraw(); }); }); }, rdy, update["busy"] && !rdy); }
}
static void header(Box b) {
  const Theme &c = C.c; C.fill({b.x, b.y + b.h - 1, b.w, 1}, c.line); float r = b.x + b.w - 46; button("panel", {r, b.y + 11, 34, 34}, L"", I_PANEL, PLAIN, [] { panelOn = !panelOn; }, L"Show or hide files (Ctrl+B)");
  const double size = engines["context"].n; if (size) { const double part = std::min(1.0, used / size); const wstring t = num(part * 100, 0) + L"% of " + kctx(size); const float w = C.width(t, Small); r -= w + 12; const Box m{r - 82, b.y + 11, w + 92, 34}; if (engines["sized"] && hit("ctx", m, openSize, L"Context in use. Click to change its size")) C.fill(m, c.hover, 8); C.label(t, {r, b.y, w + 1, b.h}, c.dim, Small); r -= 72; bricks({r, b.y + b.h / 2 - 4, 62, 8}, 10, part, part > 0.85 ? c.bad : c.accent); r -= 18; }
  if (!speed.empty() || running) { // tokens as they arrive, a quarter of a second per bar
    if (!speed.empty()) { const wstring t = W(speed); const float w = C.width(t, SmallBold); r -= w; C.label(t, {r, b.y, w + 1, b.h}, c.ink, SmallBold); r -= 12; }
    float most = 4; for (float v : rate) most = std::max(most, v); const int n = 32; if (b.w > 640) { r -= n * 4; for (int i = 0; i < n; i++) { const float h = 3 + 21 * rate[i] / most; C.fill({r + i * 4, b.y + b.h / 2 + 12 - h, 3, h}, rate[i] > 0 ? (running ? c.amber : c.accent) : c.line, 1); } r -= 16; }
  }
  C.label(W(project), {b.x + 24, b.y + 7, std::max(1.f, r - b.x - 30), 24}, c.ink, Bold); C.label(W(root + whereNote), {b.x + 24, b.y + 29, std::max(1.f, r - b.x - 30), 20}, c.dim, Small);
}
static void attach(const string &bytes, const char *type) { if (attached.size() < 4 && bytes.size() <= 5000000) { Picture p; p.src = C.decode(bytes); if (p.src) attached.push_back({string("data:image/") + type + ";base64," + b64(bytes), p}); redraw(); } }
static void attachFile(const wstring &path) {
  string e = U(path.substr(path.rfind('.') == wstring::npos ? path.size() : path.rfind('.') + 1)); for (char &c : e) c = (char)tolower(c); if (e == "jpg") e = "jpeg"; if (e != "png" && e != "jpeg" && e != "gif" && e != "webp") return;
  HANDLE f = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, 0, nullptr); if (f == INVALID_HANDLE_VALUE) return;
  const DWORD n = GetFileSize(f, nullptr); DWORD got = 0; if (n <= 5000000) { string s(n, 0); ReadFile(f, &s[0], n, &got, nullptr); attach(s, e.c_str()); } CloseHandle(f);
}
static bool pasteImage() {
  if (IsClipboardFormatAvailable(CF_UNICODETEXT) || !OpenClipboard(win)) return false; bool did = false;
  if (HBITMAP h = (HBITMAP)GetClipboardData(CF_BITMAP)) { Ref<IWICBitmap> b; Ref<IStream> s; Ref<IWICBitmapEncoder> e; Ref<IWICBitmapFrameEncode> f; did = true;
    if (SUCCEEDED(C.wic->CreateBitmapFromHBITMAP(h, nullptr, WICBitmapIgnoreAlpha, b.out())) && SUCCEEDED(CreateStreamOnHGlobal(nullptr, TRUE, s.out())) && SUCCEEDED(C.wic->CreateEncoder(GUID_ContainerFormatPng, nullptr, e.out())) && SUCCEEDED(e->Initialize(s.p, WICBitmapEncoderNoCache)) && SUCCEEDED(e->CreateNewFrame(f.out(), nullptr)) && SUCCEEDED(f->Initialize(nullptr)) && SUCCEEDED(f->WriteSource(b.p, nullptr)) && SUCCEEDED(f->Commit()) && SUCCEEDED(e->Commit())) {
      HGLOBAL g; if (SUCCEEDED(GetHGlobalFromStream(s.p, &g))) { STATSTG st{}; s->Stat(&st, STATFLAG_NONAME); attach(string((char *)GlobalLock(g), (size_t)st.cbSize.QuadPart), "png"); GlobalUnlock(g); } } }
  CloseClipboard(); return did;
}
static void sendMsg() {
  const string t = trim(U(textOf(msg))); if (t.empty() || (running && !lasting)) return; string l; for (auto &a : attached) l += (l.empty() ? "" : ",") + q(a.first);
  N.send("/send", "{\"text\":" + q(t) + ",\"images\":[" + l + "],\"persistent\":" + (persistent ? "true" : "false") + "}", [](int code, const string &s) { if (code == 200) { setText(msg, L""); attached.clear(); redraw(); } else fault(code == 409 ? "Wait for the current task to finish." : s); });
}
static void stopTask() { persistent = false; N.send("/cancel"); }
static float dock(Box b, bool draw) { // from the bottom up; returns its height
  const Theme &c = C.c; const float w = std::min(820.f, b.w - 32), x = b.x + (b.w - w) / 2; const int n = std::max(2, std::min(9, (int)SendMessageW(msg, EM_GETLINECOUNT, 0, 0)));
  const string level = engines["think"]["level"].s, m = engines["model"].s; bool found = false; for (auto &e : engines["list"].a) if (e["name"].s == engines["engine"].s) for (auto &k2 : e["models"].a) found |= k2.s == m;
  const wstring mt = m.empty() ? L"Choose a model" : W(m) + (found ? L"" : L" (not found)"), cmd = W(check["command"].s); const float full = std::min(300.f, C.width(mt, SmallBold) + 46), icons = (canHub + canTune) * 38.f;
  // What does not fit gets shorter, one after the other, before the model's name does. With too little room even for icons, what is about the model gets a row of its own.
  wstring v, tt; float cw = 0, tw = 0, pw = 0, sw = 0, see = 0; int less = 0;
  const auto left = [&] {
    v = less > 4 ? L"" : !cmd.empty() ? cmd : less < 2 ? L"Check after edits" : L"Check"; see = !screenState["available"] ? 0 : less < 5 ? 100.f : 34.f; cw = std::min(220.f, buttonW(v, true)); tt = level.empty() ? L"" : less < 1 ? L"Thinking: " + W(level) : capital(level); tw = level.empty() ? 0 : C.width(tt, Small) + 34;
    pw = less < 3 ? buttonW(L"Persistent", true) : 34; sw = !engines["swarm"].has() ? 0 : less < 4 ? buttonW(L"Swarm", true) : 34; return 48 + cw + pw + sw + (see ? see + 16 : 12);
  };
  const auto fits = [&] { const float l = left(); return l + icons + (tw ? tw + 4 : 0) + 64 + std::min(120.f, full) <= w; };
  while (less < 6 && !fits()) less++;
  const bool two = less > 5; if (two) for (less = 1; less < 6 && left() > w - 10; less++) {}
  const float text = n * 24.f, pics = attached.empty() ? 0 : 76, h = text + pics + 72 + (two ? 38 : 0), strip = nowText.empty() ? 0 : 32, top = (undo.has() && !running ? 42 : 0) + strip; if (!draw) return h + top + 16;
  float y = b.y + b.h - h - 16;
  if (strip) { // a brick that breathes, what is going on, for how long, and how far
    const float ty = y - top, mid = ty + 14, left = x + 14; const double s = (GetTickCount64() - nowSince) / 1000.0; const wstring t = W(nowText), ago = s < 2 ? L"" : secs(std::floor(s) * 1000);
    const float bar = nowPart >= 0 && w > 420 ? 120.f : 0, tw = std::min(C.width(t, SmallBold) + 2, w - 130 - bar - 20);
    C.fill({left, mid - 4.5f, 9, 9}, ticks % 4 < 2 ? c.amber : c.accent, 2.5f); C.label(t, {left + 20, ty, tw, 28}, c.ink, SmallBold); C.label(ago, {left + 30 + tw, ty, 90, 28}, c.dim, Small);
    if (bar) bricks({x + w - bar - 14, mid - 4, bar, 8}, 14, nowPart, c.accent);
  }
  if (top > strip) { const auto &f = undo["files"].a; const string id = undo["id"].s; C.label(L"Last edits: " + (f.size() == 1 ? W(f[0]["path"].s) : plural(f.size(), L"file")), {x + 14, y - 40, w - 160, 34}, c.dim, Small);
    button("undo", {x + w - 130, y - 40, 130, 34}, L"Undo edits", I_UNDO, LINE, [id] { N.send("/undo", body({{"id", q(id)}}), orFault()); }); }
  const Box k{x, y, w, h}; C.fill(k, c.raise, 16); C.edge(k, GetFocus() == msg ? c.accent : c.line, 16, GetFocus() == msg ? 1.5f : 1);
  msgBox = {x + 18, y + 14 + pics, w - 32, text}; msgShow = true;
  if (pics) for (size_t i = 0; i < attached.size(); i++) { const Box t{x + 18 + i * 76, y + 12, 66, 66}; C.clip(t); picture(attached[i].second, t.x, t.y, 130, 66); C.unclip(); button("pic" + std::to_string(i), {t.x + 42, t.y + 2, 22, 22}, L"", I_X, LINE, [i] { if (i < attached.size()) attached.erase(attached.begin() + i); }, L"Remove image"); }
  float by = y + h - (two ? 84 : 46), l = x + 10, r = x + w - 48;
  button("clip", {l, by, 34, 34}, L"", I_CLIP, PLAIN, [] { wchar_t f[2048] = L""; OPENFILENAMEW o{}; o.lStructSize = sizeof o; o.hwndOwner = win; o.lpstrFilter = L"Images\0*.png;*.jpg;*.jpeg;*.gif;*.webp\0"; o.lpstrFile = f; o.nMaxFile = 2048; o.Flags = OFN_FILEMUSTEXIST | OFN_NOCHANGEDIR; if (GetOpenFileNameW(&o)) attachFile(f); focusMsg(); }, L"Attach an image. You can also paste or drop one."); l += 38;
  button("check", {l, by, cw, 34}, v, I_SHIELD, PLAIN, [] { modal = CHECK; fieldText["check"] = W(check["command"].s); kbd.clear(); redraw(); }, L"Run a command after edits", false, !cmd.empty()); l += cw + 4;
  if (see) { const bool on = (bool)screenState["on"]; button("screen", {l, by, see, 34}, see > 34 ? L"Screen" : L"", I_SCREEN, PLAIN, [on] { const auto flip = [on] { N.send("/screen", body({{"on", on ? "false" : "true"}}), orFault()); }; if (on) return flip();
      vector<Row> t{para(L"tokencode can see everything on your screen, and click and type in other programs, until you turn it off. Screenshots stay on this computer.")}; if (!screenState["vision"]) t.push_back(para(L"The model that is loaded cannot read images, so it works from the names of buttons and fields only.")); openAsk("Let tokencode control the screen?", t, "Turn on", flip); }, L"Let tokencode see and control your screen", false, on); l += see + 4; }
  button("persistent", {l, by, pw, 34}, pw > 34 ? L"Persistent" : L"", I_ENDLESS, PLAIN, [] { if (!lasting) persistent = !persistent; focusMsg(); }, L"Keeps improving the project, round after round, until you press Stop", false, persistent); l += pw + 4;
  if (sw) { const bool on = (bool)engines["swarm"]["on"], can = engines["swarm"]["can"].n > 1; const wstring why = can ? L"Several agents build at the same time, each its own files. Turning it on or off starts the model again." : W(engines["swarm"]["why"].s);
    button("swarm", {l, by, sw, 34}, sw > 34 ? L"Swarm" : L"", I_SWARM, PLAIN, [on] { if (running) return; N.send("/swarm", body({{"on", on ? "false" : "true"}}), [](int code, const string &s) { if (code != 200) fault(s); loadModels(); }); focusMsg(); }, why.c_str(), !can, on); l += sw + 4; }
  if (two) { by += 38; l = x + 10; }
  if (running) button("stop", {r, by, 36, 36}, L"", I_STOP, GO, stopTask, L"Stop (Esc)"); else button("send", {r, by, 36, 36}, L"", I_UP, GO, sendMsg, L"Send (Enter)");
  const float mw = std::min(std::max(60.f, r - l - 14 - icons - (tw ? tw + 4 : 0)), full); r = (two ? l + icons + (tw ? tw + 4 : 0) : r - mw - 8);
  { const Box t{r, by, mw, 34}; if (hit("model", t, [] { loadModels(); modal = MENU; menuS = {}; kbd.clear(); SetFocus(win); }, L"Engine and model")) C.fill(t, c.hover, 8); C.label(mt, {t.x + 10, by, mw - 38, 34}, c.ink, SmallBold); icon(I_OPEN, t.x + mw - 24, by + 9, c.dim, 16); }
  if (tw) { r -= tw + 4; const Box t{r, by, tw, 34}; if (hit("think", t, [r, tw] { thinkAt = r + tw / 2; loadModels(); modal = THINK; kbd.clear(); SetFocus(win); }, L"How long the model thinks")) C.fill(t, c.hover, 8); C.label(tt, {t.x + 8, by, tw - 28, 34}, c.dim, Small); icon(I_OPEN, t.x + tw - 22, by + 9, c.dim, 16); }
  if (canHub) { r -= 38; button("hub", {r, by, 34, 34}, L"", I_CUBE, PLAIN, openHub, L"Get models"); } if (canTune) { r -= 38; button("tune", {r, by, 34, 34}, L"", I_BOLT, PLAIN, openTune, L"Find the quickest settings for this model", running); }
  return h + top + 16;
}
struct Entry { string path; int deep; bool dir; };
static void sidePanel(Box b) {
  const Theme &c = C.c; C.fill({b.x, b.y, 1, b.h}, c.line); float x = b.x + 12; size_t live = 0; for (auto &j : jobs.a) live += j["status"].s == "running"; const wstring names[] = {L"Files", L"Preview", live ? L"Jobs (" + std::to_wstring(live) + L")" : L"Jobs"};
  for (int i = 0; i < 3; i++) { const float w = buttonW(names[i], false) + 4; button("tab" + std::to_string(i), {x, b.y + 11, w, 34}, names[i], nullptr, PLAIN, [i] { tab = i; }, L"", false, tab == i); x += w + 4; }
  button("hide", {b.x + b.w - 44, b.y + 11, 34, 34}, L"", I_X, PLAIN, [] { panelOn = false; }, L"Hide panel"); Box in{b.x + 1, b.y + 56, b.w - 1, b.h - 56};
  if (tab == 0) {
    if (modal == NONE) { fieldBox = {b.x + 14, in.y, b.w - 28, 38}; fieldShow = true; } in.y += 48; in.h -= 48; string f = trim(U(fieldText["files"])); for (char &k : f) k = (char)tolower(k); vector<Entry> list; std::set<string> dirs; vector<string> all; for (auto &k : files.a) all.push_back(k.s);
    std::stable_sort(all.begin(), all.end(), [](const string &a, const string &b) { return (a.find('/') != string::npos) > (b.find('/') != string::npos); });
    if (!f.empty()) { for (auto &p : all) { string l = p; for (char &k : l) k = (char)tolower(k); if (l.find(f) != string::npos && list.size() < 200) list.push_back({p, 0, false}); } }
    else { std::function<void(const string &, int)> walk = [&](const string &dir, int deep) { for (auto &p : all) { if (p.compare(0, dir.size(), dir)) continue; const size_t s = p.find('/', dir.size()); if (s == string::npos) { list.push_back({p, deep, false}); continue; } const string d = p.substr(0, s + 1); if (dirs.insert(d).second) { list.push_back({d, deep, true}); if (openDirs.count(d)) walk(d, deep + 1); } } }; walk("", 0); }
    C.clip(in); float y = in.y - fileS.pos; const float y0 = y;
    for (auto &e : list) { const Box r{b.x + 8, y, b.w - 20, 30}; if (C.seen(r)) { const string p = e.path; const float ix = b.x + 14 + e.deep * 16; const bool h = hit("f" + p, r, [p] { if (p.back() != '/') openFile(p); else if (!openDirs.erase(p)) openDirs.insert(p); }); if (h || p == shown) C.fill(r, c.hover, 7); icon(e.dir ? (openDirs.count(p) ? I_OPEN : I_CHEV) : I_DOC, ix, y + 7, e.dir ? c.amber : c.dim, 16); C.label(W(f.empty() ? base(p) : p), {ix + 24, y, std::max(1.f, b.x + b.w - ix - 44), 30}, c.ink, Small); } y += 30; }
    if (list.empty()) C.label(f.empty() ? L"This folder is empty." : L"No files match.", {in.x, y + 20, in.w, 30}, c.dim, Small, 1); C.unclip(); scrollArea(fileS, in, y - y0);
  } else if (tab == 1) {
    if (!shown.empty()) { C.label(W(shown), {b.x + 18, in.y, b.w - 36, 28}, c.dim, MonoSmall); in.y += 32; in.h -= 32; } C.clip(in);
    if (!viewNote.empty()) { Text t(W(viewNote), Small); C.fit(t, in.w - 48); C.text(t, in.x + 24, in.y + 24, in.w - 48, c.dim); } else if (shownPic.src) picture(shownPic, in.x + 16, in.y + 8, in.w - 32, in.h - 24);
    else { const float g = C.width(std::to_wstring(lines.size()), MonoSmall) + 28; const size_t a = (size_t)(viewS.pos / 19), z = std::min(lines.size(), a + (size_t)(in.h / 19) + 2); for (size_t i = a; i < z; i++) { const float y = in.y + i * 19 - viewS.pos; C.label(std::to_wstring(i + 1), {in.x, y, g - 12, 19}, c.dim, MonoSmall, 2); C.clip({in.x + g, in.y, in.w - g, in.h}); words(lines[i], in.x + g - viewX, y, 20000, c.ink); C.unclip(); } }
    C.unclip(); if (viewNote.empty() && !shownPic.src) scrollArea(viewS, in, lines.size() * 19.f + 20);
  } else {
    C.clip(in); float y = in.y - jobS.pos; const float y0 = y; if (jobs.a.empty()) { Text t(L"Dev servers and other commands left running appear here.", Small); C.fit(t, in.w - 48); C.text(t, in.x + 24, y + 24, in.w - 48, c.dim); }
    for (size_t k = jobs.a.size(), n = 0; k-- > 0 && n < 8; n++) { const J &j = jobs.a[k]; const string id = j["id"].s; const bool open = openJobs.count(id) > 0, live2 = j["status"].s == "running"; const Box r{b.x + 8, y, b.w - 20, 34}; if (hit("j" + id, r, [id] { if (!openJobs.erase(id)) openJobs.insert(id); })) C.fill(r, c.hover, 8); C.fill({b.x + 18, y + 13, 9, 9}, live2 ? c.amber : j["status"].s == "failed" ? c.bad : c.accent, 2.5f); C.label(W(j["command"].s), {b.x + 36, y, b.w - 130, 34}, c.ink, MonoSmall); C.label(W(j["status"].s), {b.x + b.w - 94, y, 74, 34}, c.dim, Small, 2); y += 36;
      if (open) { Text t(W(j["output"] ? j["output"].s : "No output yet"), MonoSmall); C.fit(t, b.w - 64); C.fill({b.x + 18, y, b.w - 40, t.h + 20}, c.soft, 8); C.text(t, b.x + 30, y + 10, b.w - 64, c.ink); y += t.h + 28; if (live2) { button("k" + id, {b.x + 18, y, 90, 32}, L"Stop job", nullptr, LINE, [id] { N.send("/kill", body({{"id", q(id)}}), [](int, const string &) { fetch("/jobs", jobs); }); }); y += 40; } } }
    C.unclip(); scrollArea(jobS, in, y - y0);
  }
}
static void place(HWND h, Box b, bool show, bool oneLine) {
  const float s = C.scale; RECT was; GetWindowRect(h, &was); MapWindowPoints(nullptr, win, (POINT *)&was, 2); if (oneLine) b = {b.x + 12, b.y + (b.h - 22) / 2, b.w - 24, 22};
  const RECT r{(LONG)std::lround(b.x * s), (LONG)std::lround(b.y * s), (LONG)std::lround((b.x + b.w) * s), (LONG)std::lround((b.y + b.h) * s)}; const bool vis = (GetWindowLongW(h, GWL_STYLE) & WS_VISIBLE) != 0;
  if (show && (!vis || !EqualRect(&r, &was))) SetWindowPos(h, nullptr, r.left, r.top, r.right - r.left, r.bottom - r.top, SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW); else if (!show && vis) { const bool had = GetFocus() == h; ShowWindow(h, SW_HIDE); if (had) SetFocus(win); }
}
static void paint(HDC dc, int pw, int ph) {
  if (!C.begin(dc, pw, ph)) return;
  const float w = pw / C.scale, h = ph / C.scale; hits.clear(); picks.clear(); solids.clear(); scrolls.clear(); msgShow = fieldShow = false; const Theme &c = C.c;
  if (!ready) { const float s = 92; C.logo(w / 2 - s / 2, h / 2 - s, s); C.label(L"Starting tokencode", {0, h / 2 + 18, w, 30}, c.dim, Small, 1); }
  else {
    const float side = w < 760 ? 200 : 252, pane = panelOn ? std::min(w - side - 380, std::max(300.f, w * 0.36f)) : 0; const bool shows = pane > 240; const Box m{side, 0, w - side - (shows ? pane : 0), h};
    const string was = hot; const float px = mx; if (modal != NONE) { hot.clear(); mx = -1; } // nothing under a dialog reacts
    sidebar({0, 0, side, h}); header({m.x, 0, m.w, 56}); const float d = dock(m, false); conversation({m.x, 56, m.w, h - 56 - d}); dock(m, true); if (shows) sidePanel({w - pane, 0, pane, h});
    hot = was; mx = px; if (modal != NONE) { fieldShow = false; drawModal(w, h); msgShow = false; }
    const string use = !fieldShow ? "" : modal == HUB ? "hub" : modal == CHECK ? "check" : modal == CTX ? "size" : "files";
    if (fieldShow) { C.fill(fieldBox, c.raise, 9); C.edge(fieldBox, GetFocus() == field ? c.accent : c.line, 9); }
    if (!use.empty() && use != fieldUse) { fieldUse = use; hint = use == "hub" ? L"Search Hugging Face" : use == "files" ? L"Filter files" : use == "size" ? L"Automatic, " + kctx(sizes["auto"].n) + L" now" : check["suggestion"] ? L"For example " + W(check["suggestion"].s) : L"A test or build command"; setText(field, fieldText[use]); if (use != "files") PostMessageW(win, WM_APP + 3, 0, 0); }
  }
  if (tipOn) for (auto &k : hits) if (k.id == hot && !k.tip.empty()) { const float tw = C.width(k.tip, Small) + 20; Box b{std::min(std::max(6.f, k.box.x + k.box.w / 2 - tw / 2), w - tw - 6), k.box.y + k.box.h + 36 > h ? k.box.y - 34 : k.box.y + k.box.h + 6, tw, 28}; for (auto &f : {std::make_pair(msgShow, msgBox), std::make_pair(fieldShow, fieldBox)}) if (f.first && b.cut(f.second).w > 0 && b.cut(f.second).h > 0) { b.y = k.box.y + 3; b.x = std::max(6.f, k.box.x - tw - 6); } /* fields are always on top */ C.fill(b, c.ink, 7); C.label(k.tip, {b.x, b.y, b.w, b.h}, c.page, Small, 1); break; }
  C.end(dc);
}

// ---- input

static LRESULT CALLBACK onEdit(HWND h, UINT m, WPARAM a, LPARAM b, UINT_PTR, DWORD_PTR) {
  const bool ctrl = GetKeyState(VK_CONTROL) < 0, shift = GetKeyState(VK_SHIFT) < 0;
  if (m == WM_KEYDOWN) {
    if (a == VK_RETURN && !shift) { if (h == msg) sendMsg(); else if (modal == CHECK || (modal == CTX && sizeOk)) for (auto &k : hits) if (k.id == "save") { Fn f = k.run; f(); break; } return 0; }
    if (a == VK_ESCAPE || (ctrl && (a == 'N' || a == 'B')) || a == VK_TAB) return SendMessageW(win, m, a, b);
    if (ctrl && a == 'A') { SendMessageW(h, EM_SETSEL, 0, -1); return 0; }
    if (h == msg && (a == VK_PRIOR || a == VK_NEXT)) return SendMessageW(win, m, a, b);
  }
  if (m == WM_CHAR && ((a == '\r' && !shift) || a == 27 || a == '\t' || a == 1 || a == 2 || a == 14)) return 0;
  if (m == WM_PASTE && h == msg && pasteImage()) return 0;
  if (m == WM_MOUSEWHEEL) return SendMessageW(win, m, a, b);
  if (m == WM_SETFOCUS || m == WM_KILLFOCUS) { if (m == WM_SETFOCUS) kbd.clear(); redraw(); }
  const LRESULT r = DefSubclassProc(h, m, a, b);
  if (m == WM_PAINT && !GetWindowTextLengthW(h)) { HDC dc = GetDC(h); HGDIOBJ f = SelectObject(dc, editFont); SetBkMode(dc, TRANSPARENT); const UINT d = C.c.dim; SetTextColor(dc, RGB(d >> 16, d >> 8 & 255, d & 255)); RECT t; GetClientRect(h, &t); DrawTextW(dc, h == msg ? (lasting ? L"Write something for the next round" : engines["makes"].s == "video" ? L"Describe a short clip" : engines["makes"].s == "3D" ? L"Attach a picture of one thing, or describe it" : engines["makes"].has() ? L"Describe a picture" : L"Describe a change, or ask about the code") : hint.c_str(), -1, &t, DT_NOPREFIX | DT_END_ELLIPSIS | DT_SINGLELINE); SelectObject(dc, f); ReleaseDC(h, dc); }
  return r;
}
static void setLook() {
  DWORD light = 1, size = sizeof light; RegGetValueW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize", L"AppsUseLightTheme", RRF_RT_REG_DWORD, nullptr, &light, &size); wchar_t v[8]; if (GetEnvironmentVariableW(L"TOKENCODE_THEME", v, 8)) light = v[0] == 'l';
  C.theme(light ? LIGHT : DARK); BOOL dark = !light; DwmSetWindowAttribute(win, 20, &dark, sizeof dark); const UINT k = C.c.side; const COLORREF bar = RGB(k >> 16, k >> 8 & 255, k & 255); DwmSetWindowAttribute(win, 35, &bar, sizeof bar); // the title bar joins the sidebar on Windows 11
  if (editBrush) DeleteObject(editBrush); const UINT r = C.c.raise; editBrush = CreateSolidBrush(RGB(r >> 16, r >> 8 & 255, r & 255)); InvalidateRect(msg, nullptr, TRUE); InvalidateRect(field, nullptr, TRUE); redraw();
}
static void setScale(float s) {
  C.scale = s; if (s == editScale) return; editScale = s; if (editFont) DeleteObject(editFont);
  editFont = CreateFontW(-(int)std::lround(15 * s), 0, 0, 0, FW_NORMAL, 0, 0, 0, DEFAULT_CHARSET, 0, 0, CLEARTYPE_QUALITY, 0, C.sans.c_str()); for (HWND h : {msg, field}) SendMessageW(h, WM_SETFONT, (WPARAM)editFont, TRUE);
}
static UINT32 letterAt(const Pick &p, float x, float y) { BOOL tail = FALSE, in = FALSE; DWRITE_HIT_TEST_METRICS m{}; if (!p.t->l) return 0; p.t->l->HitTestPoint(x - p.box.x, y - p.box.y, &tail, &in, &m); return m.textPosition + (tail ? m.length : 0); }
static void tick() {
  ticks++; const bool away = IsIconic(win); if (!ready) return;
  static string makes; if (engines["makes"].s != makes) { makes = engines["makes"].s; InvalidateRect(msg, nullptr, TRUE); } // the hint in the empty box
  if (!running && !nowText.empty() && !away) redraw();
  if (running) { memmove(rate, rate + 1, sizeof rate - sizeof *rate); rate[31] = (float)arrived; if (!away) redraw(); } else if (arrived) arrived = 0; arrived = 0;
  if (refreshAt && ticks >= refreshAt) { refreshAt = 0; refresh(); }
  if (hubFind && ticks >= hubFind) { hubFind = 0; if (modal == HUB) findHub(); }
  if (sizeFind && ticks >= sizeFind) { sizeFind = 0; if (modal == CTX) weigh(); }
  if (ticks >= updateAt) { updateAt = ticks + (update["busy"] ? 3 : updateAsked ? 8 : 240); loadUpdate(); }
  if (!hot.empty() && !tipOn && GetTickCount() - hotSince > 500) { tipOn = true; redraw(); }
  if (away) return;
  if (ticks % 20 == 2) fetch("/load", load);
  if (ticks % 12 == 3) N.get("/jobs", [](int c, const string &s) { static string was; if (c == 200 && s != was) { was = s; jobs = J::parse(s); hits.clear(); redraw(); } });
  if (hubBusy && ticks % 4 == 0) pollHub();
  if (modal == BENCH && (bench["progress"].has() || bench["busy"]) && ticks % 6 == 0) loadBench();
}
static void scrollBy(float x, float y, float by, bool wide) {
  for (size_t i = scrolls.size(); i-- > 0;) if (scrolls[i].first.in(x, y)) { Scroll &s = *scrolls[i].second; if (wide && &s == &viewS) { viewX = std::max(0.f, viewX + by); redraw(); return; } if (&s == &logS) follow = false; s.to = std::min(std::max(0.f, s.to + by), s.max); BOOL smooth = TRUE; SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, &smooth, 0); if (smooth) SetTimer(win, 2, 15, nullptr); else s.pos = s.to; if (&s == &logS && s.to >= s.max - 2) follow = true; redraw(); return; }
}
static std::atomic<bool> ownEnded{false}; static HANDLE childIn = nullptr, child = nullptr;
static wstring placeFile() { wchar_t p[32768]; const DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", p, 32768); return n && n < 32768 ? wstring(p) + L"\\tokencode-window.dat" : L""; }
static void savePlace() {
  WINDOWPLACEMENT p{}; p.length = sizeof p; DWORD n; if (!GetWindowPlacement(win, &p)) return;
  HANDLE f = CreateFileW(placeFile().c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, 0, nullptr); if (f != INVALID_HANDLE_VALUE) { WriteFile(f, &p, sizeof p, &n, nullptr); CloseHandle(f); }
}
static bool loadPlace() {
  WINDOWPLACEMENT p{}; DWORD n = 0; HANDLE f = CreateFileW(placeFile().c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, 0, nullptr); if (f == INVALID_HANDLE_VALUE) return false;
  ReadFile(f, &p, sizeof p, &n, nullptr); CloseHandle(f); if (n != sizeof p || p.length != sizeof p || !MonitorFromRect(&p.rcNormalPosition, MONITOR_DEFAULTTONULL)) return false; // that screen is gone
  if (p.showCmd != SW_SHOWMAXIMIZED) p.showCmd = SW_SHOWNORMAL; return SetWindowPlacement(win, &p);
}
static LRESULT CALLBACK proc(HWND h, UINT m, WPARAM a, LPARAM b) {
  const float x = GET_X_LPARAM(b) / C.scale, y = GET_Y_LPARAM(b) / C.scale;
  switch (m) {
    case WM_PAINT: { PAINTSTRUCT p; HDC dc = BeginPaint(h, &p); RECT r; GetClientRect(h, &r); if (r.right > 0 && r.bottom > 0) paint(dc, r.right, r.bottom); EndPaint(h, &p); if (r.right > 0) { place(msg, msgBox, msgShow, false); place(field, fieldBox, fieldShow, true); } return 0; }
    case WM_ERASEBKGND: return 1;
    case WM_SIZE: redraw(); return 0;
    case WM_GETMINMAXINFO: ((MINMAXINFO *)b)->ptMinTrackSize = {(LONG)(680 * C.scale), (LONG)(480 * C.scale)}; return 0;
    case WM_DPICHANGED: { setScale(HIWORD(a) / 96.f); const RECT *r = (RECT *)b; SetWindowPos(h, nullptr, r->left, r->top, r->right - r->left, r->bottom - r->top, SWP_NOZORDER | SWP_NOACTIVATE); redraw(); return 0; }
    case WM_SETTINGCHANGE: if (b && !wcscmp((wchar_t *)b, L"ImmersiveColorSet")) setLook(); return 0;
    case WM_CTLCOLOREDIT: { const UINT i = C.c.ink, r = C.c.raise; SetTextColor((HDC)a, RGB(i >> 16, i >> 8 & 255, i & 255)); SetBkColor((HDC)a, RGB(r >> 16, r >> 8 & 255, r & 255)); return (LRESULT)editBrush; }
    case WM_COMMAND: if (HIWORD(a) == EN_CHANGE) { if ((HWND)b == field) { const wstring t = textOf(field); if (fieldText[fieldUse] != t) { fieldText[fieldUse] = t; if (fieldUse == "hub") hubFind = ticks + 2; if (fieldUse == "size") { sizeFind = ticks + 2; sizeOk = false; } } } redraw(); } return 0;
    case WM_CALL: { std::unique_ptr<Fn> f((Fn *)a ? (Fn *)a : (Fn *)b); (*f)(); return 0; }
    case WM_LINES: { picks.clear(); for (auto &l : N.take()) event(J::parse(l)); if (sel.t) { bool has = false; for (auto &i : items) { has |= sel.t == &i->t; for (auto &k : i->blocks) { has |= sel.t == &k.t; for (auto &r : k.rows) for (auto &t : r) has |= sel.t == &t; } for (auto &k : i->tools) has |= sel.t == &k.out; } for (auto &l : lines) has |= sel.t == &l; if (!has) sel.t = nullptr; } static DWORD last = 0; if (GetTickCount() - last > 40) { last = GetTickCount(); redraw(); } else SetTimer(h, 3, 40, nullptr); return 0; } // at most 25 times a second: the processor is for the model
    case WM_APP + 3: SetFocus(field); return 0;
    case WM_TIMER:
      if (a == 1) tick(); else if (a == 4) playClips(); else if (a == 3) { KillTimer(h, 3); redraw(); }
      else if (a == 2) { bool more = false; for (Scroll *s : {&logS, &sideS, &fileS, &viewS, &jobS, &modalS, &menuS}) { const float d = s->to - s->pos; if (std::fabs(d) > 0.5f) { s->pos += d * 0.35f; more = true; } else s->pos = s->to; } if (!more) KillTimer(h, 2); redraw(); }
      return 0;
    case WM_MOUSEWHEEL: { POINT p{GET_X_LPARAM(b), GET_Y_LPARAM(b)}; ScreenToClient(h, &p); scrollBy(p.x / C.scale, p.y / C.scale, -GET_WHEEL_DELTA_WPARAM(a) / 120.f * 96, GetKeyState(VK_SHIFT) < 0); return 0; }
    case WM_MOUSEMOVE: {
      mx = x; my = y; if (drag) { drag->pos = drag->to = std::min(std::max(0.f, (y - dragOff - dragBox.y) / std::max(1.f, dragBox.h - dragBox.w) * drag->max), drag->max); if (drag == &logS) follow = drag->pos >= drag->max - 2; redraw(); return 0; }
      if (spin.id) { if (Item *i = solidOf(spin.id)) { i->turn -= (x - spin.x) / 2; i->tilt = std::min(89.f, std::max(-89.f, i->tilt + (y - spin.y) / 2)); spin.x = x; spin.y = y; lookAt(spin.id, false); } return 0; }
      if (sel.on) { for (auto &p : picks) if (p.t == sel.t) { const UINT32 k = letterAt(p, x, y); if (k != sel.b) { sel.b = k; redraw(); } } return 0; }
      string now; for (size_t i = hits.size(); i-- > 0;) if (hits[i].box.in(x, y)) { now = hits[i].id; break; }
      if (now != hot) { hot = now; hotSince = GetTickCount(); tipOn = false; redraw(); } TRACKMOUSEEVENT t{sizeof t, TME_LEAVE, h, 0}; TrackMouseEvent(&t); return 0;
    }
    case WM_MOUSELEAVE: mx = my = -1; if (!hot.empty()) { hot.clear(); tipOn = false; } redraw(); return 0;
    case WM_SETCURSOR: if (LOWORD(b) == HTCLIENT && (HWND)a == h) { bool text = false; for (auto &p : picks) text |= p.box.in(mx, my); SetCursor(LoadCursorW(nullptr, (LPCWSTR)(!hot.empty() ? IDC_HAND : text ? IDC_IBEAM : IDC_ARROW))); return TRUE; } break;
    case WM_LBUTTONDOWN: {
      kbd.clear(); sel.t = nullptr; if (modal == NONE && GetFocus() != msg) SetFocus(msg); SetCapture(h);
      for (size_t i = scrolls.size(); i-- > 0;) { const Box &s = scrolls[i].first; Scroll *p = scrolls[i].second; if (p->max > 1 && s.in(x, y) && x > s.x + s.w - 12) { const float all = p->max + s.h, th = std::max(30.f, s.h * s.h / all), ty = s.y + (s.h - th) * p->pos / p->max; drag = p; dragOff = y >= ty && y < ty + th ? y - ty : th / 2; dragBox = {0, s.y, th, s.h}; return 0; } }
      if (modal == NONE) for (auto &s : solids) if (s.first.in(x, y)) { spin.id = s.second; spin.x = x; spin.y = y; return 0; }
      for (size_t i = hits.size(); i-- > 0;) if (hits[i].box.in(x, y)) { redraw(); return 0; } // runs when released
      for (auto &p : picks) if (p.box.in(x, y)) { sel.t = p.t; sel.a = sel.b = letterAt(p, x, y); sel.on = true; } redraw(); return 0;
    }
    case WM_LBUTTONDBLCLK: for (auto &p : picks) if (p.box.in(x, y)) { const wstring &s = p.t->s; UINT32 k = letterAt(p, x, y), z = k; while (k > 0 && (iswalnum(s[k - 1]) || s[k - 1] == '_')) k--; while (z < s.size() && (iswalnum(s[z]) || s[z] == '_')) z++; sel.t = p.t; sel.a = k; sel.b = z; SetFocus(h); redraw(); } return 0;
    case WM_LBUTTONUP: {
      ReleaseCapture(); if (spin.id) { const int id = spin.id; spin.id = 0; lookAt(id, true); return 0; } const bool was = drag || sel.on; drag = nullptr; if (sel.on) { sel.on = false; if (sel.a == sel.b) sel.t = nullptr; else SetFocus(h); } redraw(); if (was && sel.t) return 0;
      for (size_t i = hits.size(); i-- > 0;) if (hits[i].box.in(x, y) && hits[i].id == hot) { const Fn f = hits[i].run; tipOn = false; if (f) f(); redraw(); break; } return 0;
    }
    case WM_CHAR: if (a == ' ' && !kbd.empty()) return 0; if (a >= 32 && modal == NONE && ready) { focusMsg(); SendMessageW(msg, m, a, b); } return 0;
    case WM_KEYDOWN: {
      const bool ctrl = GetKeyState(VK_CONTROL) < 0;
      if (ctrl && a == 'C' && sel.t) { const UINT32 f = std::min(sel.a, sel.b); copyText(sel.t->s.substr(f, std::max(sel.a, sel.b) - f)); }
      else if (ctrl && a == 'N' && modal == NONE) { chatPost("/chat/new", body({{"root", q(root)}})); focusMsg(); }
      else if (ctrl && a == 'B' && modal == NONE) panelOn = !panelOn;
      else if (a == VK_ESCAPE) { if (modal != NONE) close(); else if (running) stopTask(); else focusMsg(); }
      else if (a == VK_TAB && !hits.empty()) { const int n = (int)hits.size(), by = GetKeyState(VK_SHIFT) < 0 ? -1 : 1; int at = by > 0 ? -1 : n; for (int i = 0; i < n; i++) if (hits[i].id == kbd) at = i; at += by; if (at < 0 || at >= n) { if (modal == NONE) { focusMsg(); redraw(); return 0; } at = (at + n) % n; } kbd = hits[at].id; SetFocus(h); }
      else if ((a == VK_RETURN || a == VK_SPACE) && !kbd.empty()) { for (auto &k : hits) if (k.id == kbd) { const Fn f = k.run; if (f) f(); break; } }
      else if (a == VK_RETURN && modal == ASK) { for (auto &k : hits) if (k.id == "yes") { const Fn f = k.run; f(); break; } }
      else if (a == VK_PRIOR || a == VK_NEXT) { Scroll &s = modal != NONE ? modalS : logS; for (auto &k : scrolls) if (k.second == &s) { scrollBy(k.first.x + 5, k.first.y + 5, (a == VK_NEXT ? 0.85f : -0.85f) * k.first.h, false); break; } }
      redraw(); return 0;
    }
    case WM_DROPFILES: { const UINT n = DragQueryFileW((HDROP)a, ~0u, nullptr, 0); for (UINT i = 0; i < n; i++) { wchar_t f[2048]; if (DragQueryFileW((HDROP)a, i, f, 2048)) attachFile(f); } DragFinish((HDROP)a); return 0; }
    case WM_CLOSE: if (running && !ownEnded && MessageBoxW(h, L"A task is still running. Stop it and close tokencode?", L"tokencode", MB_OKCANCEL | MB_ICONEXCLAMATION) != IDOK) return 0; savePlace(); DestroyWindow(h); return 0;
    case WM_DESTROY: PostQuitMessage(0); return 0;
  }
  return DefWindowProcW(h, m, a, b);
}

// ---- start and stop

static void attachTo(const string &url) {
  if (!N.open(win, url)) return; ready = true; noPreview(); N.listen(); pollHub(); loadUpdate(); updateAt = ticks + 240; fetch("/load", load);
  N.get("/boost?quick", [](int c, const string &s) { canBoost = c == 200 && s != "null"; redraw(); }); RECT r; GetClientRect(win, &r); panelOn = r.right / C.scale >= 1500; SetFocus(msg); redraw();
}
static bool startServer() {
  wchar_t p[32768]; GetModuleFileNameW(nullptr, p, 32768); wstring exe(p); exe = exe.substr(0, exe.find_last_of(L'\\')) + L"\\tokencode.exe";
  SECURITY_ATTRIBUTES give{sizeof give, nullptr, TRUE}; HANDLE outR, outW, inR; CreatePipe(&outR, &outW, &give, 0); SetHandleInformation(outR, HANDLE_FLAG_INHERIT, 0); CreatePipe(&inR, &childIn, &give, 0); SetHandleInformation(childIn, HANDLE_FLAG_INHERIT, 0); SetEnvironmentVariableW(L"TOKENCODE_WINDOW", L"1");
  STARTUPINFOW si{}; si.cb = sizeof si; si.dwFlags = STARTF_USESTDHANDLES; si.hStdInput = inR; si.hStdOutput = si.hStdError = outW; PROCESS_INFORMATION pi{}; wstring line = L"\"" + exe + L"\" --app";
  if (!CreateProcessW(exe.c_str(), &line[0], nullptr, nullptr, TRUE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi)) { MessageBoxW(win, L"tokencode.exe could not be started. Install tokencode again.", L"tokencode", MB_ICONERROR); return false; }
  CloseHandle(outW); CloseHandle(inR); CloseHandle(pi.hThread); child = pi.hProcess; static std::mutex lock; static string text; static std::atomic<bool> got{false};
  std::thread([outR] {
    char buf[4096]; DWORD n;
    while (ReadFile(outR, buf, sizeof buf, &n, nullptr) && n) {
      if (got) continue; // keep the pipe empty
      std::lock_guard<std::mutex> hold(lock); text.append(buf, n); const size_t at = text.find("running at http://127.0.0.1:"), end = at == string::npos ? at : text.find('\n', at); if (end == string::npos) continue;
      const string url = trim(text.substr(at + 11, end - at - 11)); got = true; N.win = win; N.post([url] { attachTo(url); });
    }
  }).detach();
  // The process is watched, not the pipe: the installer of an update inherits the pipe and waits for this window.
  std::thread([] {
    WaitForSingleObject(child, INFINITE); ownEnded = true; // it stopped by itself: an update, or an error at the start
    Sleep(300); DWORD code = 0; GetExitCodeProcess(child, &code); N.win = win; N.quiet = true;
    N.post([code] { string said; { std::lock_guard<std::mutex> hold(lock); said = text; } if (!got && code) MessageBoxW(win, said.empty() ? L"tokencode stopped." : W(said).c_str(), L"tokencode", MB_ICONERROR); PostMessageW(win, WM_CLOSE, 0, 0); });
  }).detach();
  return true;
}
int WINAPI WinMain(HINSTANCE inst, HINSTANCE, LPSTR cmd, int) {
  app = inst; const string args = cmd; const bool joins = !args.compare(0, 10, "--connect "); // shows a server that already runs on this computer, for testing
  if (!joins) { // two copies would compete for the same memory and model server
    CreateMutexW(nullptr, FALSE, L"Local\\tokencode-window");
    if (GetLastError() == ERROR_ALREADY_EXISTS) { if (HWND w = FindWindowW(L"tokencode-window", nullptr)) { if (IsIconic(w)) ShowWindow(w, SW_RESTORE); SetForegroundWindow(w); } return 0; }
  }
  CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED); INITCOMMONCONTROLSEX ic{sizeof ic, ICC_STANDARD_CLASSES}; InitCommonControlsEx(&ic);
  if (!C.init()) { MessageBoxW(nullptr, L"Direct2D, a part of Windows, could not be started.", L"tokencode", MB_ICONERROR); return 1; }
  WNDCLASSEXW k{sizeof k}; k.style = CS_DBLCLKS; k.lpfnWndProc = proc; k.hInstance = inst; k.lpszClassName = L"tokencode-window"; k.hCursor = LoadCursorW(nullptr, (LPCWSTR)IDC_ARROW); k.hIcon = (HICON)LoadImageW(inst, MAKEINTRESOURCEW(1), IMAGE_ICON, 64, 64, 0); k.hIconSm = (HICON)LoadImageW(inst, MAKEINTRESOURCEW(1), IMAGE_ICON, 16, 16, 0); RegisterClassExW(&k);
  const HDC dc = GetDC(nullptr); const float s = GetDeviceCaps(dc, LOGPIXELSX) / 96.f; ReleaseDC(nullptr, dc); C.scale = s;
  win = CreateWindowExW(0, k.lpszClassName, L"tokencode", WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN, CW_USEDEFAULT, CW_USEDEFAULT, (int)(1280 * s), (int)(840 * s), nullptr, nullptr, inst, nullptr);
  msg = CreateWindowExW(0, L"EDIT", L"", WS_CHILD | ES_MULTILINE | ES_AUTOVSCROLL | ES_WANTRETURN, 0, 0, 10, 10, win, nullptr, inst, nullptr); field = CreateWindowExW(0, L"EDIT", L"", WS_CHILD | ES_AUTOHSCROLL, 0, 0, 10, 10, win, nullptr, inst, nullptr);
  for (HWND h : {msg, field}) { SendMessageW(h, EM_SETLIMITTEXT, 400000, 0); SetWindowSubclass(h, onEdit, 1, 0); } setScale(s); setLook(); DragAcceptFiles(win, TRUE); if (!loadPlace()) ShowWindow(win, SW_SHOWNORMAL); SetTimer(win, 1, 250, nullptr); N.win = win;
  if (joins) attachTo(trim(args.substr(10))); else if (!startServer()) return 1;
  MSG m; while (GetMessageW(&m, nullptr, 0, 0) > 0) { TranslateMessage(&m); DispatchMessageW(&m); }
  N.quiet = true; if (childIn) CloseHandle(childIn); // tokencode stops its model and quits when this closes
  if (child && WaitForSingleObject(child, 15000) != WAIT_OBJECT_0) TerminateProcess(child, 1);
  ExitProcess(0);
}
