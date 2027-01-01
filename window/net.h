// Talks to tokencode's server on this computer. Replies come back on the window's thread.
#pragma once
#include <winsock2.h>
#include <windows.h>
#include <winhttp.h>
#include <algorithm>
#include <atomic>
#include <functional>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

inline std::wstring W(const std::string &s) {
  if (s.empty()) return L"";
  int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
  std::wstring w(n, 0); MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), &w[0], n); return w;
}
inline std::string U(const std::wstring &s) {
  if (s.empty()) return "";
  int n = WideCharToMultiByte(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0, nullptr, nullptr);
  std::string r(n, 0); WideCharToMultiByte(CP_UTF8, 0, s.data(), (int)s.size(), &r[0], n, nullptr, nullptr); return r;
}
inline std::string enc(const std::string &s) {
  std::string r; char b[4];
  for (unsigned char c : s) if (isalnum(c) || strchr("-_.~", c)) r += (char)c; else { snprintf(b, sizeof b, "%%%02X", c); r += b; }
  return r;
}

constexpr UINT WM_CALL = WM_APP + 1, WM_LINES = WM_APP + 2;

struct Net {
  HWND win = nullptr; HINTERNET session = nullptr, server = nullptr; std::wstring token; unsigned short port = 0;
  std::mutex lock; std::vector<std::string> lines; std::atomic<bool> told{false}, quiet{false};

  /** url is http://127.0.0.1:<port>/?t=<token>. Nothing else is ever connected to. */
  bool open(HWND w, const std::string &url) {
    const std::string head = "http://127.0.0.1:"; const size_t t = url.find("/?t=");
    if (url.compare(0, head.size(), head) || t == std::string::npos) return false;
    win = w; token = W(url.substr(t + 4));
    session = WinHttpOpen(L"tokencode", WINHTTP_ACCESS_TYPE_NO_PROXY, nullptr, nullptr, 0);
    WinHttpSetTimeouts(session, 5000, 5000, 30000, 0); // some replies wait for a person, such as the folder picker
    DWORD many = 32; WinHttpSetOption(session, WINHTTP_OPTION_MAX_CONNS_PER_SERVER, &many, sizeof many);
    server = WinHttpConnect(session, L"127.0.0.1", port = (unsigned short)atoi(url.c_str() + head.size()), 0);
    return server != nullptr;
  }
  /** Run something on the window's thread. */
  void post(std::function<void()> f) { auto *p = new std::function<void()>(std::move(f)); if (!PostMessageW(win, WM_CALL, 0, (LPARAM)p)) delete p; }
  HINTERNET start(const wchar_t *method, const std::string &path, const std::string &body) {
    HINTERNET r = WinHttpOpenRequest(server, method, W(path).c_str(), nullptr, nullptr, nullptr, 0);
    if (!r) return nullptr;
    const std::wstring h = L"x-token: " + token + L"\r\ncontent-type: application/json\r\n";
    if (WinHttpSendRequest(r, h.c_str(), (DWORD)-1, body.empty() ? nullptr : (void *)body.data(), (DWORD)body.size(), (DWORD)body.size(), 0) && WinHttpReceiveResponse(r, nullptr)) return r;
    WinHttpCloseHandle(r); return nullptr;
  }
  using Done = std::function<void(int, const std::string &)>;
  void call(const wchar_t *method, std::string path, std::string body, Done done) {
    if (!server) return;
    std::thread([=] {
      std::string out; DWORD code = 0, size = sizeof code;
      if (HINTERNET r = start(method, path, body)) {
        WinHttpQueryHeaders(r, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, nullptr, &code, &size, nullptr);
        char buf[16384]; DWORD n;
        while (WinHttpReadData(r, buf, sizeof buf, &n) && n) out.append(buf, n);
        WinHttpCloseHandle(r);
      }
      if (done) post([=] { done((int)code, out); });
    }).detach();
  }
  void get(const std::string &path, Done done) { call(L"GET", path, "", done); }
  void send(const std::string &path, const std::string &body = "{}", Done done = nullptr) { call(L"POST", path, body, done); }

  void tell(std::string line) {
    { std::lock_guard<std::mutex> hold(lock); lines.push_back(std::move(line)); }
    if (!told.exchange(true)) PostMessageW(win, WM_LINES, 0, 0); // one message for everything that has arrived
  }
  std::vector<std::string> take() { told = false; std::lock_guard<std::mutex> hold(lock); return std::move(lines); }
  /** Events are read from a plain socket: WinHTTP hands over a piece only once the next one has come. */
  void stream() {
    SOCKET k = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP); sockaddr_in to{}; to.sin_family = AF_INET; to.sin_port = htons(port); to.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    const std::string ask = "GET /events HTTP/1.1\r\nHost: 127.0.0.1\r\nx-token: " + U(token) + "\r\n\r\n";
    if (connect(k, (sockaddr *)&to, sizeof to) == 0 && ::send(k, ask.data(), (int)ask.size(), 0) == (int)ask.size()) {
      std::string raw, text; char buf[16384]; int n; bool head = true; size_t left = 0;
      while ((n = recv(k, buf, sizeof buf, 0)) > 0) {
        raw.append(buf, n);
        if (head) { const size_t e = raw.find("\r\n\r\n"); if (e == std::string::npos) continue; if (raw.compare(0, 12, "HTTP/1.1 200")) break; raw.erase(0, e + 4); head = false; tell("{\"type\":\"reset\"}"); }
        for (;;) { // the pieces of a chunked reply: length in hex, the data, an empty line
          if (left) { if (raw.size() < left + 2) break; text.append(raw, 0, left); raw.erase(0, left + 2); left = 0; }
          const size_t e = raw.find("\r\n"); if (e == std::string::npos) break;
          left = strtoul(raw.c_str(), nullptr, 16); raw.erase(0, e + 2); if (!left) break;
        }
        size_t at = 0, end;
        while ((end = text.find("\n\n", at)) != std::string::npos) { if (!text.compare(at, 6, "data: ")) tell(text.substr(at + 6, end - at - 6)); at = end + 2; }
        text.erase(0, at);
      }
    }
    closesocket(k);
  }
  void listen() {
    WSADATA w; WSAStartup(MAKEWORD(2, 2), &w);
    std::thread([this] { while (!quiet) { stream(); if (!quiet) tell("{\"type\":\"gone\"}"); Sleep(1000); } }).detach();
  }
};
