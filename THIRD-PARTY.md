# Third-party work in Nocturne

What the app and the server install from npm, PyPI and Maven keeps the licence of each package. This file lists work that
was adapted into Nocturne's own source.

## Glass27

The look, its values and the optical model of the "Glass27" theme (`app/src/renderer/src/lib/glass27/`,
`app/src/renderer/src/glass27.css`) follow **RustyFiles** (https://github.com/gelenmedya/rustyfiles), whose glass follows
**amazing-glass** (https://github.com/tomacco/amazing-glass). Both are under the MIT License:

    Copyright (c) 2026 Özer Güzel (gelenmedya)
    Copyright (c) 2026 Ivan Tomac

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.

## UnifiedPush

The Android app receives Web Push through **UnifiedPush**: `org.unifiedpush.android:connector`
(https://codeberg.org/UnifiedPush/android-connector) and `org.unifiedpush.android:embedded-fcm-distributor`
(https://codeberg.org/UnifiedPush/android-embedded_fcm_distributor). Both are installed from Maven as they are, not
adapted, and are under the Apache License, Version 2.0 (https://www.apache.org/licenses/LICENSE-2.0). With them come Tink,
Gson, the Kotlin standard library and kotlinx.coroutines (Apache License, Version 2.0) and Protocol Buffers for Java
(BSD 3-Clause, Copyright Google Inc.; https://github.com/protocolbuffers/protobuf/blob/main/LICENSE).
