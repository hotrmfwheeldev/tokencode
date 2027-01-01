// A small JSON reader for what tokencode's own server sends.
#pragma once
#include <cstdlib>
#include <string>
#include <utility>
#include <vector>

struct J {
  enum T { Nul, Bool, Num, Str, Arr, Obj } t = Nul;
  double n = 0; std::string s; std::vector<J> a; std::vector<std::pair<std::string, J>> o;
  const J &operator[](const char *k) const { static const J none; for (auto &p : o) if (p.first == k) return p.second; return none; }
  explicit operator bool() const { return t == Bool || t == Num ? n != 0 : t == Str ? !s.empty() : t != Nul; }
  bool has() const { return t != Nul; }

  static J parse(const std::string &x) { const char *p = x.c_str(); return value(p, p + x.size(), 0); }
  static std::string quote(const std::string &x) {
    std::string r = "\"";
    for (unsigned char c : x) {
      if (c == '"' || c == '\\') { r += '\\'; r += (char)c; }
      else if (c < 32) { char b[8]; snprintf(b, sizeof b, "\\u%04x", c); r += b; }
      else r += (char)c;
    }
    return r + "\"";
  }
private:
  static void space(const char *&p, const char *e) { while (p < e && (*p == ' ' || *p == '\n' || *p == '\r' || *p == '\t')) p++; }
  static void utf8(std::string &r, unsigned c) {
    if (c < 0x80) r += (char)c;
    else if (c < 0x800) { r += (char)(0xC0 | c >> 6); r += (char)(0x80 | (c & 63)); }
    else if (c < 0x10000) { r += (char)(0xE0 | c >> 12); r += (char)(0x80 | (c >> 6 & 63)); r += (char)(0x80 | (c & 63)); }
    else { r += (char)(0xF0 | c >> 18); r += (char)(0x80 | (c >> 12 & 63)); r += (char)(0x80 | (c >> 6 & 63)); r += (char)(0x80 | (c & 63)); }
  }
  static unsigned hex(const char *&p, const char *e) { unsigned v = 0; for (int i = 0; i < 4 && p < e; i++, p++) v = v * 16 + (*p <= '9' ? *p - '0' : (*p | 32) - 'a' + 10); return v; }
  static std::string str(const char *&p, const char *e) {
    std::string r; p++;
    while (p < e && *p != '"') {
      if (*p != '\\') { const char *q = p; while (q < e && *q != '"' && *q != '\\') q++; r.append(p, q); p = q; continue; }
      if (++p >= e) break;
      const char c = *p++;
      if (c == 'u') {
        unsigned v = hex(p, e);
        if (v >= 0xD800 && v < 0xDC00 && p + 1 < e && p[0] == '\\' && p[1] == 'u') { p += 2; v = 0x10000 + ((v - 0xD800) << 10) + (hex(p, e) - 0xDC00); }
        utf8(r, v);
      } else r += c == 'n' ? '\n' : c == 't' ? '\t' : c == 'r' ? '\r' : c == 'b' ? '\b' : c == 'f' ? '\f' : c;
    }
    if (p < e) p++;
    return r;
  }
  static J value(const char *&p, const char *e, int depth) {
    J j; space(p, e);
    if (p >= e || depth > 60) return j;
    if (*p == '"') { j.t = Str; j.s = str(p, e); }
    else if (*p == '{' || *p == '[') {
      const bool obj = *p++ == '{'; j.t = obj ? Obj : Arr;
      for (space(p, e); p < e && *p != '}' && *p != ']'; space(p, e)) {
        if (*p == ',') { p++; continue; }
        if (!obj) { const char *was = p; j.a.push_back(value(p, e, depth + 1)); if (p == was) break; continue; }
        if (*p != '"') break;
        std::string k = str(p, e); space(p, e); if (p < e && *p == ':') p++;
        j.o.emplace_back(std::move(k), value(p, e, depth + 1));
      }
      if (p < e) p++;
    }
    else if (*p == 't') { j.t = Bool; j.n = 1; p += 4; }
    else if (*p == 'f') { j.t = Bool; p += 5; }
    else if (*p == 'n') p += 4;
    else { char *q; j.t = Num; j.n = strtod(p, &q); p = q; }
    if (p > e) p = e;
    return j;
  }
};
