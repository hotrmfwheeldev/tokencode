// Drawing with Direct2D and DirectWrite, which are parts of Windows, on the processor: no graphics memory is used.
#pragma once
#include <winsock2.h>
#include <windows.h>
#include <d2d1.h>
#include <d2d1helper.h>
#include <dwrite.h>
#include <wincodec.h>
#include <algorithm>
#include <cmath>
#include <map>
#include <string>
#include <vector>

template <class T> struct Ref {
  T *p = nullptr;
  Ref() {} Ref(const Ref &o) : p(o.p) { if (p) p->AddRef(); } Ref(Ref &&o) noexcept : p(o.p) { o.p = nullptr; }
  Ref &operator=(Ref o) noexcept { std::swap(p, o.p); return *this; }
  ~Ref() { if (p) p->Release(); }
  T *operator->() const { return p; } explicit operator bool() const { return p; }
  T **out() { if (p) p->Release(); p = nullptr; return &p; }
};

struct Box {
  float x = 0, y = 0, w = 0, h = 0;
  bool in(float a, float b) const { return a >= x && a < x + w && b >= y && b < y + h; }
  Box pad(float d) const { return {x + d, y + d, w - 2 * d, h - 2 * d}; }
  Box cut(Box o) const { float l = std::max(x, o.x), t = std::max(y, o.y); return {l, t, std::max(0.f, std::min(x + w, o.x + o.w) - l), std::max(0.f, std::min(y + h, o.y + o.h) - t)}; }
  operator D2D1_RECT_F() const { return {x, y, x + w, y + h}; }
};

struct Theme { UINT side, page, raise, soft, hover, line, ink, dim, accent, on, amber, good, bad, goodbg, badbg, word, str, num; };
constexpr Theme DARK{0x0a0e18, 0x0f1420, 0x182033, 0x151c2c, 0x202a42, 0x27324d, 0xe9edf7, 0x95a2be, 0x7ba3ff, 0x0b1222, 0xf2a93b, 0x67d39a, 0xff8f80, 0x12301f, 0x3a1b1c, 0xc4a3ff, 0xf2c078, 0x7fd6e0};
constexpr Theme LIGHT{0xe9edf6, 0xfafbfe, 0xffffff, 0xf0f3fa, 0xdde4f2, 0xd2d9e8, 0x131a2a, 0x55617b, 0x2353b4, 0xffffff, 0xd98c16, 0x17703f, 0xb42318, 0xe3f5ea, 0xfdeae7, 0x7a3bb8, 0x8a5200, 0x0f6b78};

enum Font { Body, Bold, Small, SmallBold, Head, Big, Mono, MonoSmall, FONTS };
/** kind: b bold, c code, a link, k word, s string, n number, m comment */
struct Span { UINT32 at, n; char kind; std::string url; };
struct Text {
  std::wstring s; std::vector<Span> spans; Font font = Body;
  Ref<IDWriteTextLayout> l; float w = -1, h = 0; int gen = -1;
  Text() {} Text(std::wstring t, Font f = Body) : s(std::move(t)), font(f) {}
};

struct Canvas {
  Ref<ID2D1Factory> d2d; Ref<IDWriteFactory> dw; Ref<IWICImagingFactory> wic; Ref<ID2D1DCRenderTarget> rt; Ref<ID2D1SolidColorBrush> brush;
  Ref<IDWriteTextFormat> fonts[FONTS]; Ref<ID2D1StrokeStyle> round;
  std::map<UINT, Ref<ID2D1SolidColorBrush>> brushes; std::map<std::string, Ref<ID2D1PathGeometry>> paths; std::map<std::wstring, Text> labels;
  Theme c = DARK; std::wstring sans, mono; int gen = 0; bool mute = false; float scale = 1;
  HDC mem = nullptr; HBITMAP bmp = nullptr; int pw = 0, ph = 0; std::vector<Box> clips;

  std::wstring family(std::initializer_list<const wchar_t *> names) {
    Ref<IDWriteFontCollection> all; dw->GetSystemFontCollection(all.out());
    for (auto n : names) { UINT32 i; BOOL has = FALSE; if (SUCCEEDED(all->FindFamilyName(n, &i, &has)) && has) return n; }
    return L"Segoe UI";
  }
  bool init() {
    if (FAILED(D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, d2d.out())) || FAILED(DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory), (IUnknown **)dw.out()))) return false;
    CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, __uuidof(IWICImagingFactory), (void **)wic.out());
    sans = family({L"Segoe UI Variable Text", L"Segoe UI", L"Inter", L"Noto Sans", L"DejaVu Sans"}); mono = family({L"Cascadia Code", L"Cascadia Mono", L"Consolas", L"JetBrains Mono", L"DejaVu Sans Mono", L"Liberation Mono"});
    struct { float size, line; bool bold, mono; } f[FONTS] = {{15, 24, 0, 0}, {15, 24, 1, 0}, {13, 19, 0, 0}, {13, 19, 1, 0}, {19, 27, 1, 0}, {34, 42, 1, 0}, {13.5f, 21, 0, 1}, {12.5f, 19, 0, 1}};
    for (int i = 0; i < FONTS; i++) {
      dw->CreateTextFormat((f[i].mono ? mono : sans).c_str(), nullptr, f[i].bold ? DWRITE_FONT_WEIGHT_SEMI_BOLD : DWRITE_FONT_WEIGHT_NORMAL, DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL, f[i].size, L"", fonts[i].out());
      fonts[i]->SetLineSpacing(DWRITE_LINE_SPACING_METHOD_UNIFORM, f[i].line, f[i].line * 0.5f + f[i].size * 0.35f);
    }
    d2d->CreateStrokeStyle(D2D1::StrokeStyleProperties(D2D1_CAP_STYLE_ROUND, D2D1_CAP_STYLE_ROUND, D2D1_CAP_STYLE_ROUND, D2D1_LINE_JOIN_ROUND), nullptr, 0, round.out());
    return true;
  }
  void theme(const Theme &t) { c = t; brushes.clear(); labels.clear(); gen++; }
  bool begin(HDC dc, int w, int h) {
    const auto kind = D2D1::RenderTargetProperties(D2D1_RENDER_TARGET_TYPE_SOFTWARE, D2D1::PixelFormat(DXGI_FORMAT_B8G8R8A8_UNORM, D2D1_ALPHA_MODE_IGNORE));
    if (!rt && FAILED(d2d->CreateDCRenderTarget(&kind, rt.out()))) return false;
    if (w != pw || h != ph) {
      if (!mem) mem = CreateCompatibleDC(dc);
      BITMAPINFO b{}; b.bmiHeader = {sizeof(BITMAPINFOHEADER), w, -h, 1, 32, BI_RGB}; void *bits;
      HBITMAP fresh = CreateDIBSection(dc, &b, DIB_RGB_COLORS, &bits, nullptr, 0);
      if (!fresh) return false;
      SelectObject(mem, fresh); if (bmp) DeleteObject(bmp);
      bmp = fresh; pw = w; ph = h;
    }
    RECT r{0, 0, w, h}; rt->BindDC(mem, &r); rt->SetDpi(96 * scale, 96 * scale);
    if (!brush) rt->CreateSolidColorBrush(D2D1::ColorF(0), brush.out());
    if (labels.size() > 1500) labels.clear();
    rt->BeginDraw(); rt->Clear(D2D1::ColorF(c.page)); clips = {{0, 0, w / scale, h / scale}};
    return true;
  }
  void end(HDC dc) {
    if (rt->EndDraw() == (HRESULT)D2DERR_RECREATE_TARGET) { rt = {}; brush = {}; brushes.clear(); labels.clear(); gen++; }
    BitBlt(dc, 0, 0, pw, ph, mem, 0, 0, SRCCOPY);
  }
  ID2D1Brush *use(UINT color, float a = 1) { brush->SetColor(D2D1::ColorF(color, a)); return brush.p; }
  void clip(Box b) { b = b.cut(clips.back()); clips.push_back(b); rt->PushAxisAlignedClip(b, D2D1_ANTIALIAS_MODE_ALIASED); }
  void unclip() { clips.pop_back(); rt->PopAxisAlignedClip(); }
  bool seen(Box b) { Box k = b.cut(clips.back()); return !mute && k.w > 0 && k.h > 0; }

  void fill(Box b, UINT color, float r = 0, float a = 1) { if (seen(b)) { if (r) rt->FillRoundedRectangle(D2D1::RoundedRect(b, r, r), use(color, a)); else rt->FillRectangle(b, use(color, a)); } }
  void edge(Box b, UINT color, float r, float w = 1) { if (seen(b)) rt->DrawRoundedRectangle(D2D1::RoundedRect(b.pad(w / 2), r, r), use(color), w); }

  /** Lay out a text for a width; kept until either changes. */
  Text &fit(Text &t, float w) {
    if (t.l && t.gen == gen && std::fabs(t.w - w) < 0.5f) return t;
    dw->CreateTextLayout(t.s.c_str(), (UINT32)t.s.size(), fonts[t.font].p, std::max(1.f, w), 1e6f, t.l.out());
    t.w = w; t.gen = gen;
    for (auto &k : t.spans) {
      DWRITE_TEXT_RANGE r{k.at, k.n};
      if (k.kind == 'b') t.l->SetFontWeight(DWRITE_FONT_WEIGHT_SEMI_BOLD, r);
      if (k.kind == 'c') { t.l->SetFontFamilyName(mono.c_str(), r); t.l->SetFontSize(13.5f, r); }
      if (k.kind == 'a') t.l->SetUnderline(TRUE, r);
      const UINT color = k.kind == 'a' ? c.accent : k.kind == 'c' ? c.num : k.kind == 'k' ? c.word : k.kind == 's' ? c.str : k.kind == 'n' ? c.num : k.kind == 'm' ? c.dim : 0;
      if (color && rt) { auto &b = brushes[color]; if (!b) rt->CreateSolidColorBrush(D2D1::ColorF(color), b.out()); t.l->SetDrawingEffect(b.p, r); }
    }
    DWRITE_TEXT_METRICS m{}; t.l->GetMetrics(&m); t.h = m.height;
    return t;
  }
  void text(Text &t, float x, float y, float w, UINT color) { fit(t, w); if (seen({x, y, w, t.h})) rt->DrawTextLayout({x, y}, t.l.p, use(color), D2D1_DRAW_TEXT_OPTIONS_CLIP); }

  /** One line, cut with an ellipsis. align: 0 left, 1 centre, 2 right. Returns its width. */
  float label(const std::wstring &s, Box b, UINT color, Font f = Body, int align = 0) {
    if (s.empty()) return 0;
    Text &t = labels[std::wstring(1, (wchar_t)(L'A' + f)) + s];
    if (!t.l) {
      t.s = s; t.font = f; t.gen = gen; dw->CreateTextLayout(s.c_str(), (UINT32)s.size(), fonts[f].p, 1e5f, 1e5f, t.l.out());
      t.l->SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
      DWRITE_TEXT_METRICS m{}; t.l->GetMetrics(&m); t.w = m.widthIncludingTrailingWhitespace; t.h = m.height;
      DWRITE_TRIMMING tr{DWRITE_TRIMMING_GRANULARITY_CHARACTER, 0, 0}; Ref<IDWriteInlineObject> dots; dw->CreateEllipsisTrimmingSign(fonts[f].p, dots.out()); t.l->SetTrimming(&tr, dots.p);
    }
    const float w = std::min(t.w, b.w);
    if (!seen(b)) return w;
    t.l->SetMaxWidth(std::max(1.f, t.w <= b.w ? t.w + 1 : b.w));
    rt->DrawTextLayout({align == 1 ? b.x + (b.w - w) / 2 : align == 2 ? b.x + b.w - w : b.x, b.y + (b.h - t.h) / 2}, t.l.p, use(color));
    return w;
  }
  float width(const std::wstring &s, Font f = Body) { bool m = mute; mute = true; float w = label(s, {0, 0, 1e5f, 1e5f}, 0, f); mute = m; return w; }

  /** Part of a circle, as curves. */
  static void arc(ID2D1GeometrySink *k, float ax, float ay, float bx, float by, float r, bool big, bool sweep) {
    const float dx = (bx - ax) / 2, dy = (by - ay) / 2, d = std::hypot(dx, dy); if (d < 1e-4f) return;
    r = std::max(r, d); const float h = std::sqrt(std::max(0.f, r * r - d * d)) / d * (big == sweep ? -1.f : 1.f), cx = ax + dx - dy * h, cy = ay + dy + dx * h, tau = 6.2831853f;
    float from = std::atan2(ay - cy, ax - cx), turn = std::atan2(by - cy, bx - cx) - from;
    if (sweep && turn < 0) turn += tau; if (!sweep && turn > 0) turn -= tau;
    const int n = (int)std::ceil(std::fabs(turn) / 1.58f); const float step = turn / n, f = 4.f / 3 * std::tan(step / 4) * r;
    for (int i = 0; i < n; i++, from += step) {
      const float c0 = std::cos(from), s0 = std::sin(from), c1 = std::cos(from + step), s1 = std::sin(from + step);
      k->AddBezier(D2D1::BezierSegment({cx + r * c0 - f * s0, cy + r * s0 + f * c0}, {cx + r * c1 + f * s1, cy + r * s1 - f * c1}, {cx + r * c1, cy + r * s1}));
    }
  }
  /** An SVG path of M L H V C A Z, upper or lower case. Arcs are parts of circles. */
  ID2D1PathGeometry *path(const std::string &d) {
    auto &g = paths[d]; if (g) return g.p;
    d2d->CreatePathGeometry(g.out()); Ref<ID2D1GeometrySink> k; g->Open(k.out());
    const char *p = d.c_str(); char cmd = 0; bool open = false; float x = 0, y = 0, sx = 0, sy = 0;
    auto num = [&] { while (*p == ' ' || *p == ',') p++; char *q; float v = strtof(p, &q); p = q == p ? p + 1 : q; return v; };
    while (*p) {
      while (*p == ' ') p++;
      if (!*p) break;
      if (isalpha(*p)) cmd = *p++;
      const bool rel = islower(cmd); const float ox = rel ? x : 0, oy = rel ? y : 0;
      switch (cmd | 32) {
        case 'm': { if (open) k->EndFigure(D2D1_FIGURE_END_OPEN); x = ox + num(); y = oy + num(); sx = x; sy = y; k->BeginFigure({x, y}, D2D1_FIGURE_BEGIN_FILLED); open = true; cmd = rel ? 'l' : 'L'; break; }
        case 'l': x = ox + num(); y = oy + num(); k->AddLine({x, y}); break;
        case 'h': x = ox + num(); k->AddLine({x, y}); break;
        case 'v': y = oy + num(); k->AddLine({x, y}); break;
        case 'c': { D2D1_BEZIER_SEGMENT b; b.point1.x = ox + num(); b.point1.y = oy + num(); b.point2.x = ox + num(); b.point2.y = oy + num(); x = ox + num(); y = oy + num(); b.point3 = {x, y}; k->AddBezier(b); break; }
        case 'a': { float rx = num(), ry = num(), rot = num(); bool big = num() != 0, sweep = num() != 0; (void)ry; (void)rot; const float ax = x, ay = y; x = ox + num(); y = oy + num(); arc(k.p, ax, ay, x, y, rx, big, sweep); break; }
        case 'z': k->EndFigure(D2D1_FIGURE_END_CLOSED); open = false; x = sx; y = sy; break;
        default: p++;
      }
    }
    if (open) k->EndFigure(D2D1_FIGURE_END_OPEN);
    k->Close(); return g.p;
  }
  void shape(const std::string &d, float x, float y, float size, float unit, UINT color, bool solid = false, float a = 1) {
    if (!seen({x, y, size, size})) return;
    const float s = size / unit; D2D1_MATRIX_3X2_F was; rt->GetTransform(&was);
    rt->SetTransform(D2D1::Matrix3x2F::Scale(s, s) * D2D1::Matrix3x2F::Translation(x, y));
    if (solid) rt->FillGeometry(path(d), use(color, a)); else rt->DrawGeometry(path(d), use(color, a), 1.7f, round.p);
    rt->SetTransform(was);
  }
  void logo(float x, float y, float size, float a = 1) {
    shape("M17 8a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v33a5 5 0 0 0 5 5h5a5 5 0 0 1 5 5v5a5 5 0 0 1-5 5h-8c-11 0-18-7-18-17V32H9a5 5 0 0 1-5-5v-5a5 5 0 0 1 5-5h8z", x, y, size, 64, c.accent, true, a);
    shape("M43 17h12a5 5 0 0 1 5 5v5a5 5 0 0 1-5 5h-12a5 5 0 0 1-5-5v-5a5 5 0 0 1 5-5z", x, y, size, 64, c.amber, true, a);
  }
  Ref<IWICBitmapSource> decode(const std::string &bytes) {
    Ref<IWICBitmapSource> r; Ref<IWICStream> s; Ref<IWICBitmapDecoder> d; Ref<IWICBitmapFrameDecode> f; Ref<IWICFormatConverter> v;
    if (!wic || FAILED(wic->CreateStream(s.out())) || FAILED(s->InitializeFromMemory((BYTE *)bytes.data(), (DWORD)bytes.size())) || FAILED(wic->CreateDecoderFromStream(s.p, nullptr, WICDecodeMetadataCacheOnLoad, d.out())) || FAILED(d->GetFrame(0, f.out()))
      || FAILED(wic->CreateFormatConverter(v.out())) || FAILED(v->Initialize(f.p, GUID_WICPixelFormat32bppPBGRA, WICBitmapDitherTypeNone, nullptr, 0, WICBitmapPaletteTypeCustom))) return r;
    Ref<IWICBitmap> own; if (SUCCEEDED(wic->CreateBitmapFromSource(v.p, WICBitmapCacheOnLoad, own.out()))) own->QueryInterface(__uuidof(IWICBitmapSource), (void **)r.out()); // the bytes may go now
    return r;
  }
};
