#!/usr/bin/env python3
"""
Converte um clone (tema escuro) em tema claro, trocando cor por PAPEL da
declaracao CSS, e nao por hex solto:

  background:*      -> superficies escuras viram brancas / cinza claro
  color:* / fill:*  -> texto claro vira escuro; texto sobre o acento vira branco
  border/outline/*  -> branco translucido (vidro) vira preto translucido
  --accent-*        -> acento claro vira escuro (senao some no fundo branco)

Uso: python tema-claro.py <arquivo.html>
"""
import re
import sys

HEX = re.compile(r'#([0-9a-fA-F]{3,8})\b')
DECL = re.compile(r'([-a-zA-Z]+)\s*:\s*([^;{}]{1,400})')


def split_hex(h):
    h = h.lstrip('#')
    if len(h) == 3:
        r, g, b = (int(c * 2, 16) for c in h)
        a = None
    elif len(h) == 4:
        r, g, b = (int(c * 2, 16) for c in h[:3])
        a = h[3] * 2
    elif len(h) == 6:
        r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
        a = None
    elif len(h) == 8:
        r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
        a = h[6:8]
    else:
        return None
    return r, g, b, a


def to_hex(r, g, b, a=None):
    c = lambda v: max(0, min(255, int(round(v))))
    s = '#%02x%02x%02x' % (c(r), c(g), c(b))
    return s + (a if a else '')


def lum(r, g, b):
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def chroma(r, g, b):
    return max(r, g, b) - min(r, g, b)


def darken(r, g, b, k):
    return r * k, g * k, b * k


# ---- mapeamentos por papel -------------------------------------------------

def map_bg(r, g, b, a):
    white = r > 240 and g > 240 and b > 240
    if a and white:                       # vidro branco -> vidro preto
        return to_hex(0, 0, 0, a)
    if a:
        return to_hex(r, g, b, a)         # cinzas translucidos ficam
    if chroma(r, g, b) > 50:
        return to_hex(r, g, b)            # fundo colorido (badge, status)
    L = lum(r, g, b)
    if L < 20:
        return '#ffffff'
    if L < 40:
        return '#f7f8f7'
    if L < 75:
        return '#eff0ef'
    if L >= 250:                          # branco solido: vira cinza visivel
        return '#f1f2f1'
    return to_hex(r, g, b)                # cinza claro (hover) fica


def map_text(r, g, b, a):
    if chroma(r, g, b) > 50:
        if lum(r, g, b) > 150:
            return to_hex(*darken(r, g, b, 0.62), a)
        return to_hex(r, g, b, a)
    L = lum(r, g, b)
    if L >= 200:
        return to_hex(14, 18, 17, a)      # texto claro -> quase preto
    if L >= 110:
        return to_hex(92, 101, 99, a)     # texto secundario
    if L < 60:
        return to_hex(255, 255, 255, a)   # era texto sobre o acento -> branco
    return to_hex(r, g, b, a)


def map_line(r, g, b, a):
    white = r > 240 and g > 240 and b > 240
    if a and white:
        return to_hex(0, 0, 0, a)         # borda de vidro clara -> escura
    if not a and white:
        return '#00000024'
    return to_hex(r, g, b, a)


def map_auto(r, g, b, a):
    """custom properties e valores fora de contexto conhecido"""
    if chroma(r, g, b) > 50:
        if lum(r, g, b) > 150:
            return to_hex(*darken(r, g, b, 0.66), a)
        return to_hex(r, g, b, a)
    L = lum(r, g, b)
    if L < 60:
        return '#ffffff' if not a else to_hex(0, 0, 0, a)
    if L >= 200:
        return to_hex(14, 18, 17, a)
    if L >= 110:
        return to_hex(92, 101, 99, a)
    return to_hex(r, g, b, a)


def role_of(prop):
    p = prop.lower()
    if p.startswith('--'):
        if 'contrast' in p:
            return 'on'
        if any(k in p for k in ('accent', 'lime', 'brand', 'primary', 'hover',
                                'glow', 'subtle')):
            return 'keep'
        return 'auto'
    if p in ('color', 'fill', 'stroke', 'caret-color', '-webkit-text-fill-color'):
        return 'text'
    if 'background' in p:
        return 'bg'
    if any(k in p for k in ('border', 'outline', 'shadow', 'ring')):
        return 'line'
    return 'auto'


MAP = {'bg': map_bg, 'text': map_text, 'line': map_line, 'auto': map_auto}

STATS = {'bg': 0, 'text': 0, 'line': 0, 'auto': 0, 'keep': 0, 'on': 0}


def transform_value(role, value):
    if role in ('keep', 'on'):
        if role == 'on':
            def rep(m):
                p = split_hex(m.group(0))
                if not p:
                    return m.group(0)
                r, g, b, a = p
                if lum(r, g, b) < 60:      # texto em cima do acento -> branco
                    STATS['on'] += 1
                    return to_hex(255, 255, 255, a)
                return m.group(0)
            return HEX.sub(rep, value)
        return value

    def rep(m):
        p = split_hex(m.group(0))
        if not p:
            return m.group(0)
        r, g, b, a = p
        out = MAP[role](r, g, b, a)
        if out != m.group(0).lower():
            STATS[role] += 1
        return out

    return HEX.sub(rep, value)


def main(path):
    s = open(path, encoding='utf-8', errors='replace').read()
    orig = len(s)

    # 1) acento claro (lime) -> acento escuro
    accent = [
        (r'#a8ff16', '#101412'),
        (r'#c1ff58', '#2c3230'),
        (r'#c4f80e', '#101412'),
        (r'#d4ff47', '#1a1f1c'),
        (r'#8cc400', '#3a403d'),
        (r'rgba\(\s*168\s*,\s*255\s*,\s*22\s*,\s*([0-9.]+)\s*\)', r'rgba(16,20,18,\1)'),
    ]
    for pat, rep in accent:
        s, n = re.subn(pat, rep, s, flags=re.I)
        if n:
            print(f'  acento {pat:38} -> {rep:20} {n:3d}x')

    # 2) declaramacao por declaracao
    def decl(m):
        prop, val = m.group(1), m.group(2)
        if '#' not in val:
            return m.group(0)
        return f'{prop}:{transform_value(role_of(prop), val)}'

    s = DECL.sub(decl, s)

    # 3) filtro do video do hero (vidro claro em vez de verde)
    s, n = re.subn(
        r'filter:grayscale\(\)sepia\(\)saturate\(5\)hue-rotate\(38deg\)brightness\(\.95\)',
        'filter:grayscale(1)brightness(1.15)contrast(.8)opacity(.28)',
        s)
    if n:
        print(f'  filtro do video do hero ajustado ({n}x)')

    open(path, 'w', encoding='utf-8').write(s)
    print(f'\ntamanho: {orig} -> {len(s)}')
    print('alteracoes:', STATS)


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'index.html')
