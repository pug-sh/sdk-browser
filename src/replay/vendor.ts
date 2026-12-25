/*!
 * This file bundles three libraries, each under the MIT License below:
 *
 * @rrweb/record with @rrweb/types (https://github.com/rrweb-io/rrweb)
 * Copyright (c) 2018 Contributors (https://github.com/rrweb-io/rrweb/graphs/contributors)
 *
 * base64-arraybuffer (https://github.com/niklasvh/base64-arraybuffer)
 * Copyright (c) 2012 Niklas von Hertzen
 *
 * fflate (https://github.com/101arrowz/fflate)
 * Copyright (c) 2026 Arjun Barrett
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

// The build bundles this module in place (scripts/build-vendor.mjs), so that installing the package brings
// in neither rrweb's dependency tree nor fflate.
export { record } from '@rrweb/record'
export { EventType, IncrementalSource, NodeType } from '@rrweb/types'
export { gzipSync, strToU8 } from 'fflate'
