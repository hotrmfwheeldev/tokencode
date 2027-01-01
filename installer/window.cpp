// tokencode's own window. It starts tokencode.exe without a console, shows its page, and stops it when the window
// closes. The page is drawn by WebView2, a part of Windows, so no browser has to be open. Built by installer/build.sh.
#include "webview/webview.h"
#include <commctrl.h>
#include <dwmapi.h>
#include <shellapi.h>
#include <atomic>
#include <memory>
#include <mutex>
#include <string>
#include <thread>

static std::atomic<bool> busy{false}, ended{false};
static const wchar_t *NAME = L"tokencode";

static std::wstring folder() {
  wchar_t p[32768]; GetModuleFileNameW(nullptr, p, 32768);
  std::wstring s(p); return s.substr(0, s.find_last_of(L'\\'));
}
static std::wstring wide(const std::string &s) {
  int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
  std::wstring w(n, 0); MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), &w[0], n); return w;
}
static std::wstring placeFile() {
  wchar_t p[32768]; DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", p, 32768);
  return n && n < 32768 ? std::wstring(p) + L"\\tokencode-window.dat" : L"";
}
static void savePlace(HWND w) {
  WINDOWPLACEMENT p{}; p.length = sizeof p;
  if (!GetWindowPlacement(w, &p)) return;
  HANDLE f = CreateFileW(placeFile().c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, 0, nullptr);
  if (f == INVALID_HANDLE_VALUE) return;
  DWORD n; WriteFile(f, &p, sizeof p, &n, nullptr); CloseHandle(f);
}
static bool loadPlace(HWND w) {
  WINDOWPLACEMENT p{}; DWORD n = 0;
  HANDLE f = CreateFileW(placeFile().c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, 0, nullptr);
  if (f == INVALID_HANDLE_VALUE) return false;
  ReadFile(f, &p, sizeof p, &n, nullptr); CloseHandle(f);
  if (n != sizeof p || p.length != sizeof p || !MonitorFromRect(&p.rcNormalPosition, MONITOR_DEFAULTTONULL)) return false; // that screen is gone
  if (p.showCmd != SW_SHOWMAXIMIZED) p.showCmd = SW_SHOWNORMAL;
  return SetWindowPlacement(w, &p);
}
static LRESULT CALLBACK onMessage(HWND w, UINT m, WPARAM a, LPARAM b, UINT_PTR, DWORD_PTR) {
  if (m == WM_CLOSE) {
    if (busy && !ended && MessageBoxW(w, L"A task is still running. Stop it and close tokencode?", NAME, MB_OKCANCEL | MB_ICONEXCLAMATION) != IDOK) return 0;
    savePlace(w);
  }
  return DefSubclassProc(w, m, a, b);
}

int WINAPI WinMain(HINSTANCE app, HINSTANCE, LPSTR, int) {
  // Two copies would compete for the same memory and model server.
  HANDLE one = CreateMutexW(nullptr, FALSE, L"Local\\tokencode-window");
  if (GetLastError() == ERROR_ALREADY_EXISTS) {
    HWND w = nullptr;
    while ((w = FindWindowExW(nullptr, w, L"webview", nullptr))) if (GetPropW(w, NAME)) { if (IsIconic(w)) ShowWindow(w, SW_RESTORE); SetForegroundWindow(w); break; }
    return 0;
  }
  const std::wstring exe = folder() + L"\\tokencode.exe";
  // The page is light. Drawing it on the processor leaves all graphics memory to the model.
  SetEnvironmentVariableW(L"WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", L"--disable-gpu");
  std::unique_ptr<webview::webview> view;
  try { view.reset(new webview::webview(false, nullptr)); } catch (...) {
    ShellExecuteW(nullptr, L"open", exe.c_str(), L"--app", nullptr, SW_SHOWMINNOACTIVE); // no WebView2: use the browser
    return 0;
  }
  HWND win = static_cast<HWND>(view->window().value());
  SetPropW(win, NAME, one);
  SetWindowSubclass(win, onMessage, 1, 0);
  view->set_title("tokencode");
  view->set_size(1240, 820, WEBVIEW_HINT_NONE);
  loadPlace(win);
  for (int big : {0, 1}) SendMessageW(win, WM_SETICON, big, (LPARAM)LoadImageW(app, MAKEINTRESOURCEW(1), IMAGE_ICON, big ? 64 : 16, big ? 64 : 16, 0));
  DWORD light = 1, size = sizeof light;
  RegGetValueW(HKEY_CURRENT_USER, L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize", L"AppsUseLightTheme", RRF_RT_REG_DWORD, nullptr, &light, &size);
  BOOL dark = !light; DwmSetWindowAttribute(win, 20, &dark, sizeof dark);

  view->bind("tokencodeState", [win](const std::string &r) -> std::string {
    busy = webview::detail::json_parse(r, "", 0) == "true";
    SetWindowTextW(win, L"tokencode control"); // the page is up. Screen control leaves windows with this title alone.
    return "";
  });
  view->bind("tokencodeOpen", [](const std::string &r) -> std::string {
    const std::string url = webview::detail::json_parse(r, "", 0);
    if (url.rfind("https://", 0) == 0 || url.rfind("http://", 0) == 0) ShellExecuteW(nullptr, L"open", wide(url).c_str(), nullptr, nullptr, SW_SHOWNORMAL);
    return "";
  });
  view->set_html("<!doctype html><meta name=color-scheme content='light dark'><style>body{height:100vh;margin:0;display:grid;place-items:center;font:16px system-ui;background:light-dark(#fff,#15191d);color:light-dark(#555,#aaa)}</style><p>Starting tokencode");

  SECURITY_ATTRIBUTES give{sizeof give, nullptr, TRUE};
  HANDLE outR, outW, inR, inW;
  CreatePipe(&outR, &outW, &give, 0); SetHandleInformation(outR, HANDLE_FLAG_INHERIT, 0);
  CreatePipe(&inR, &inW, &give, 0); SetHandleInformation(inW, HANDLE_FLAG_INHERIT, 0);
  SetEnvironmentVariableW(L"TOKENCODE_WINDOW", L"1");
  STARTUPINFOW si{}; si.cb = sizeof si; si.dwFlags = STARTF_USESTDHANDLES; si.hStdInput = inR; si.hStdOutput = outW; si.hStdError = outW;
  PROCESS_INFORMATION pi{};
  std::wstring line = L"\"" + exe + L"\" --app";
  if (!CreateProcessW(exe.c_str(), &line[0], nullptr, nullptr, TRUE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi)) {
    MessageBoxW(win, L"tokencode.exe could not be started. Install tokencode again.", NAME, MB_ICONERROR);
    return 1;
  }
  CloseHandle(outW); CloseHandle(inR); CloseHandle(pi.hThread);

  webview::webview *v = view.get();
  static std::atomic<bool> closing{false}, shown{false};
  static std::mutex lock; static std::string text;
  std::thread([v, outR] {
    char buf[4096]; DWORD n;
    while (ReadFile(outR, buf, sizeof buf, &n, nullptr) && n) {
      if (shown) continue; // keep the pipe empty
      std::lock_guard<std::mutex> hold(lock);
      text.append(buf, n);
      const size_t at = text.find("running at http://127.0.0.1:"), end = at == std::string::npos ? at : text.find('\n', at);
      if (end == std::string::npos) continue;
      std::string url = text.substr(at + 11, end - at - 11);
      while (!url.empty() && (url.back() == '\r' || url.back() == ' ')) url.pop_back();
      shown = true;
      v->dispatch([v, url] { v->navigate(url); });
    }
  }).detach();
  // The process is watched, not the pipe: the installer of an update inherits the pipe and waits for this window.
  std::thread([v, win, pi] {
    WaitForSingleObject(pi.hProcess, INFINITE);
    if (closing) return;
    ended = true; // it stopped by itself: an update, or an error at the start
    Sleep(300); // for its last words
    DWORD code = 0; GetExitCodeProcess(pi.hProcess, &code);
    v->dispatch([win, code] {
      std::string said; { std::lock_guard<std::mutex> hold(lock); said = text; }
      if (!shown && code) MessageBoxW(win, wide(said.empty() ? "tokencode stopped." : said).c_str(), NAME, MB_ICONERROR);
      PostMessageW(win, WM_CLOSE, 0, 0);
    });
  }).detach();
  view->run();
  closing = true;
  CloseHandle(inW); // tokencode stops its model and quits when this closes
  if (WaitForSingleObject(pi.hProcess, 15000) != WAIT_OBJECT_0) TerminateProcess(pi.hProcess, 1);
  ExitProcess(0);
}
