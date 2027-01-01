// Replies, code and changes: from text to what is drawn.
#pragma once
#include "draw.h"
#include "net.h"
#include <set>
#include <sstream>

inline std::vector<std::string> split(const std::string &s, char c) { std::vector<std::string> r; size_t at = 0, e; while ((e = s.find(c, at)) != std::string::npos) { r.push_back(s.substr(at, e - at)); at = e + 1; } r.push_back(s.substr(at)); return r; }
inline std::string trim(const std::string &s) { size_t a = s.find_first_not_of(" \t\r\n"), b = s.find_last_not_of(" \t\r\n"); return a == std::string::npos ? "" : s.substr(a, b - a + 1); }

/** Colours for code: comments, strings, words and numbers. Good enough for reading, for any language. */
inline std::vector<Span> highlight(const std::wstring &t, const std::string &name) {
  static const std::set<std::wstring> words = [] { std::set<std::wstring> r; std::wistringstream in(L"abstract as async await break case catch class const continue def default del do elif else enum except export extends extern false False finally fn for from func function go if impl implements import in interface is lambda let match mod mut new nil None not null package pass private protected pub public raise readonly return self static struct super switch this throw trait true True try type typeof undefined use using var void while with yield"); std::wstring w; while (in >> w) r.insert(w); return r; }();
  const size_t dot = name.rfind('.'); const std::string ext = " " + (dot == std::string::npos ? name : name.substr(dot + 1)) + " ";
  std::vector<Span> out;
  if (t.size() > 400000 || std::string(" md txt log csv ").find(ext) != std::string::npos) return out;
  const bool hash = std::string(" py python sh bash shell rb ruby yaml yml toml ini conf r pl ps1 powershell ").find(ext) != std::string::npos;
  const size_t n = t.size(); size_t i = 0;
  auto add = [&](size_t from, size_t to, char k) { out.push_back({(UINT32)from, (UINT32)(to - from), k, ""}); };
  while (i < n) {
    const wchar_t c = t[i], d = i + 1 < n ? t[i + 1] : 0; const size_t from = i;
    if (hash ? c == '#' && (!i || iswspace(t[i - 1])) : c == '/' && d == '/' && (!i || t[i - 1] != ':')) { while (i < n && t[i] != '\n') i++; add(from, i, 'm'); }
    else if (!hash && ((c == '/' && d == '*') || !t.compare(i, 4, L"<!--"))) { const wchar_t *e = c == '/' ? L"*/" : L"-->"; i = t.find(e, i + 2); i = i == std::wstring::npos ? n : i + wcslen(e); add(from, i, 'm'); }
    else if (c == '"' || c == '\'' || c == '`') {
      for (i++; i < n && t[i] != c && (c == '`' || t[i] != '\n'); i++) if (t[i] == '\\') i++;
      if (i < n && t[i] == c) { i++; add(from, i, 's'); } else i = from + 1;
    }
    else if (iswalpha(c) || c == '_' || c == '$') { while (i < n && (iswalnum(t[i]) || t[i] == '_' || t[i] == '$')) i++; if (words.count(t.substr(from, i - from))) add(from, i, 'k'); }
    else if (iswdigit(c)) { while (i < n && (iswalnum(t[i]) || t[i] == '.')) i++; add(from, i, 'n'); }
    else i++;
  }
  return out;
}

/** `code`, **bold** and [links](https://…) within a line. */
inline Text inlineText(const std::string &s, Font font = Body) {
  Text t; t.font = font; std::string plain; size_t i = 0;
  auto flush = [&] { t.s += W(plain); plain.clear(); };
  auto put = [&](const std::string &x, char kind, std::string url = "") { flush(); const UINT32 at = (UINT32)t.s.size(); t.s += W(x); t.spans.push_back({at, (UINT32)t.s.size() - at, kind, std::move(url)}); };
  while (i < s.size()) {
    size_t e;
    if (s[i] == '`' && (e = s.find('`', i + 1)) != std::string::npos && e > i + 1) { put(s.substr(i + 1, e - i - 1), 'c'); i = e + 1; }
    else if (!s.compare(i, 2, "**") && (e = s.find("**", i + 2)) != std::string::npos && e > i + 2) { put(s.substr(i + 2, e - i - 2), 'b'); i = e + 2; }
    else if (s[i] == '[' && (e = s.find("](http", i)) != std::string::npos && s.find(']', i) == e) {
      const size_t z = s.find(')', e); if (z == std::string::npos) { plain += s[i++]; continue; }
      const std::string url = s.substr(e + 2, z - e - 2);
      if (url.compare(0, 7, "http://") && url.compare(0, 8, "https://")) { plain += s[i++]; continue; }
      put(s.substr(i + 1, e - i - 1), 'a', url); i = z + 1;
    }
    else plain += s[i++];
  }
  flush(); return t;
}

struct Block { enum K { Para, Title, Point, Code, Table, Quote } k = Para; Text t, mark; std::string raw, lang; int deep = 0; std::vector<std::vector<Text>> rows; };

inline void markdown(std::vector<Block> &out, const std::string &source) {
  Block *code = nullptr; std::string para; int kind = -1; // what `para` collects: 0 paragraph, 1 quote
  auto end = [&] { if (kind >= 0) { Block b; b.k = kind ? Block::Quote : Block::Para; b.t = inlineText(para); out.push_back(std::move(b)); } para.clear(); kind = -1; };
  bool table = false; size_t code_at = 0;
  for (const std::string &line : split(source, '\n')) {
    const std::string s = trim(line); const size_t in = line.find_first_not_of(" \t");
    if (!s.compare(0, 3, "```")) { end(); table = false; if (code) code = nullptr; else { out.emplace_back(); code_at = out.size() - 1; code = &out[code_at]; code->k = Block::Code; code->lang = trim(s.substr(3)); } continue; }
    if (code) { code->raw += line + "\n"; continue; }
    if (s.empty()) { end(); table = false; continue; }
    size_t h = s.find_first_not_of('#');
    if (h != std::string::npos && h > 0 && h < 5 && s[h] == ' ') { end(); table = false; Block b; b.k = Block::Title; b.t = inlineText(trim(s.substr(h)), h < 3 ? Head : Bold); out.push_back(std::move(b)); continue; }
    size_t m = s.find_first_not_of("0123456789"); const bool numbered = m != std::string::npos && m > 0 && m < 4 && s[m] == '.' && s.size() > m + 1 && s[m + 1] == ' ', dot = (s[0] == '-' || s[0] == '*') && s.size() > 1 && s[1] == ' ';
    if (numbered || dot) { end(); table = false; Block b; b.k = Block::Point; b.deep = std::min(3, (int)(in / 2)); if (numbered) b.mark = Text(W(s.substr(0, m + 1))); b.t = inlineText(trim(s.substr(numbered ? m + 1 : 1))); out.push_back(std::move(b)); continue; }
    if (s[0] == '|' && s.size() > 1 && s.back() == '|') {
      end(); if (s.find_first_not_of("|-: ") == std::string::npos) continue;
      if (!table) { Block b; b.k = Block::Table; out.push_back(std::move(b)); table = true; }
      std::vector<Text> row; for (auto &cell : split(s.substr(1, s.size() - 2), '|')) row.push_back(inlineText(trim(cell), out.back().rows.empty() ? SmallBold : Small));
      out.back().rows.push_back(std::move(row)); continue;
    }
    table = false; const bool quote = s[0] == '>';
    if (kind != (quote ? 1 : 0)) end();
    kind = quote; if (!para.empty()) para += ' '; para += quote ? trim(s.substr(1)) : s;
  }
  end();
  for (Block &b : out) if (b.k == Block::Code && !b.t.l) { b.t = Text(W(b.raw.empty() ? "" : b.raw.substr(0, b.raw.size() - 1)), MonoSmall); b.t.spans = highlight(b.t.s, b.lang); }
}

/** Where the last finished part ends, so that it is laid out only once while a reply grows. Never inside code. */
inline size_t settledEnd(const std::string &s, size_t from) {
  size_t cut = from, at = from; bool fence = false, empty = false;
  while (at < s.size()) {
    const size_t e = s.find('\n', at); const std::string line = s.substr(at, e == std::string::npos ? e : e - at);
    if (!fence && empty && !line.empty()) cut = at;
    if (!trim(line).compare(0, 3, "```")) fence = !fence;
    empty = trim(line).empty();
    if (e == std::string::npos) break;
    at = e + 1;
  }
  return cut;
}
