# Third-party notices

CONVERT has no dependencies. Parts of its RAR reader are ported from libarchive, and some of
its test archives come from libarchive's test suite. CONVERT only reads RAR archives: it
never writes them (RAR's licence forbids writing a RAR-compatible archiver), and nothing in it
comes from RARLAB's unrar source.

## libarchive

<https://github.com/libarchive/libarchive>, BSD 2-Clause licence.

| CONVERT file | Ported from | Copyright |
| --- | --- | --- |
| `public/convert/rar5.js` | `libarchive/archive_read_support_format_rar5.c` | Copyright (c) 2018 Grzegorz Antoniak (http://antoniak.org) |
| `public/convert/rar4.js` | `libarchive/archive_read_support_format_rar.c` | Copyright (c) 2003-2007 Tim Kientzle; Copyright (c) 2011 Andres Mejia |
| `public/convert/ppmd7.js` | `libarchive/archive_ppmd7.c` | Public domain: Igor Pavlov (2010), based on PPMd var.H (2001) by Dmitry Shkarin |

These test files are libarchive's, decoded from its `libarchive/test/*.rar.uu` files by
`tools/make-archive-fixtures.mjs`:

| Test fixture (`tests/fixtures/archives/`) | libarchive test file |
| --- | --- |
| `rar4-stored-links.rar` | `test_read_format_rar.rar` |
| `rar4-unicode.rar` | `test_read_format_rar_unicode.rar` |
| `rar4-lowdist.rar` | `test_read_format_rar3_lowdist_reset.rar` |
| `rar4-filter.rar` | `test_read_format_rar_filter_incomplete_block.rar` |
| `rar4-password.rar` | `test_read_format_rar_encryption_data.rar` |
| `rar4-header-password.rar` | `test_read_format_rar_encryption_header.rar` |
| `rar4-solid-password.rar` | `test_read_format_rar4_solid_encrypted.rar` |

The licence, as libarchive states it:

```text
Copyright (c) 2003-2018 <author(s)>
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions
are met:
1. Redistributions of source code must retain the above copyright
   notice, this list of conditions and the following disclaimer
   in this position and unchanged.
2. Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in the
   documentation and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE AUTHOR(S) ``AS IS'' AND ANY EXPRESS OR
IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES
OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED.
IN NO EVENT SHALL THE AUTHOR(S) BE LIABLE FOR ANY DIRECT, INDIRECT,
INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT
NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF
THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## BLAKE2

`public/convert/blake2sp.js` was written from the BLAKE2 specification
(<https://www.blake2.net/>, RFC 7693). BLAKE2 and its reference code are dedicated to the
public domain (CC0 1.0); no code was copied.

## Overpass

<https://github.com/RedHatOfficial/Overpass>, SIL Open Font License 1.1. Copyright 2021 The Overpass
Project Authors. `public/fonts/` holds Overpass (600 and 800) and Overpass Mono (700), Latin
characters only. The licence is in `public/fonts/OFL.txt`.
