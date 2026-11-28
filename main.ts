// png-squeeze entry 2 — fast lossless screenshot squeezer, written fresh.
// Reads 1280x720 RGBA screenshots from /input/<id>/image.png and writes the
// smallest lossless PNG it can afford inside a 60 s wall for the whole set.
// Design for speed: one analysis pass, six filter strategies per image
// (per-row minimum-absolute-sum plus each fixed filter, the winner chosen
// by its real zlib level-9 size), colour-type reduction (grey /
// luminance-ordered palette / RGB), and a greedy lazy LZ77 tokenizer with
// hash chains plus dynamic Huffman codes; a fixed-Huffman block covers
// skewed distributions, Node zlib level 9 runs beside it and the smaller
// stream wins. Fixed work per image, no clock, no env input.
import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INDIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTDIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const CRC_TABLE = buildCrcTable();
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const MAX_CHAIN = 24;
const NICE_LEN = 64;

function buildCrcTable() {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n = n + 1) {
    let c = n;
    for (let k = 0; k < 8; k = k + 1) {
      const lowBit = c & 1;
      c = c >>> 1;
      if (lowBit !== 0) c = c ^ 0xedb88320;
    }
    table[n] = c;
  }
  return table;
}

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i = i + 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i = i + 1) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function paethPredictor(leftV, upV, upLeftV) {
  const p = leftV + upV - upLeftV;
  const pa = p > leftV ? p - leftV : leftV - p;
  const pb = p > upV ? p - upV : upV - p;
  const pc = p > upLeftV ? p - upLeftV : upLeftV - p;
  if (pa <= pb && pa <= pc) return leftV;
  if (pb <= pc) return upV;
  return upLeftV;
}

function decodeStoredPng(bytes) {
  let pos = 8;
  let width = 0;
  let height = 0;
  let colourType = 0;
  const idatParts = [];
  while (pos + 8 <= bytes.length) {
    const len = bytes[pos] * 16777216 + bytes[pos + 1] * 65536 + bytes[pos + 2] * 256 + bytes[pos + 3];
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const dataStart = pos + 8;
    if (type === 'IHDR') {
      width = bytes[dataStart] * 16777216 + bytes[dataStart + 1] * 65536 + bytes[dataStart + 2] * 256 + bytes[dataStart + 3];
      height = bytes[dataStart + 4] * 16777216 + bytes[dataStart + 5] * 65536 + bytes[dataStart + 6] * 256 + bytes[dataStart + 7];
      colourType = bytes[dataStart + 9];
    }
    if (type === 'IDAT') idatParts.push(bytes.subarray(dataStart, dataStart + len));
    pos = dataStart + len + 4;
    if (type === 'IEND') break;
  }
  if (colourType !== 6) return { ok: false, why: 'input not RGBA' };
  let total = 0;
  for (const part of idatParts) total = total + part.length;
  const zipped = new Uint8Array(total);
  let at = 0;
  for (const part of idatParts) {
    zipped.set(part, at);
    at = at + part.length;
  }
  const raw = inflateSync(zipped);
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  let src = 0;
  for (let y = 0; y < height; y = y + 1) {
    const filterKind = raw[src];
    src = src + 1;
    const rowStart = y * stride;
    const prevStart = (y - 1) * stride;
    for (let x = 0; x < stride; x = x + 1) {
      const rawByte = raw[src + x];
      const leftV = x >= 4 ? rgba[rowStart + x - 4] : 0;
      const upV = y > 0 ? rgba[prevStart + x] : 0;
      const upLeftV = y > 0 && x >= 4 ? rgba[prevStart + x - 4] : 0;
      let predict = 0;
      if (filterKind === 1) predict = leftV;
      if (filterKind === 2) predict = upV;
      if (filterKind === 3) predict = (leftV + upV) >> 1;
      if (filterKind === 4) predict = paethPredictor(leftV, upV, upLeftV);
      rgba[rowStart + x] = (rawByte + predict) & 0xff;
    }
    src = src + stride;
  }
  return { ok: true, rgba, width, height };
}

function analysePixels(rgba) {
  const seen = new Map();
  const palette = [];
  let greyFlag = true;
  let opaqueFlag = true;
  let overLimit = false;
  for (let i = 0; i < rgba.length; i = i + 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (r !== g || g !== b) greyFlag = false;
    if (a !== 255) opaqueFlag = false;
    if (overLimit === false) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      if (seen.has(key) === false) {
        if (palette.length >= 256) overLimit = true;
        if (overLimit === false) {
          seen.set(key, palette.length);
          palette.push([r, g, b, a]);
        }
      }
    }
  }
  return { palette, greyFlag, opaqueFlag, overLimit, seen };
}

function luminanceOf(entry) {
  return entry[0] * 299 + entry[1] * 587 + entry[2] * 114;
}

function sortPaletteLuminance(palette, seen) {
  const order = palette.map((entry, idx) => idx);
  order.sort((a, b) => {
    const la = luminanceOf(palette[a]);
    const lb = luminanceOf(palette[b]);
    if (la !== lb) return la - lb;
    if (palette[a][0] !== palette[b][0]) return palette[a][0] - palette[b][0];
    if (palette[a][1] !== palette[b][1]) return palette[a][1] - palette[b][1];
    if (palette[a][2] !== palette[b][2]) return palette[a][2] - palette[b][2];
    return palette[a][3] - palette[b][3];
  });
  const sorted = order.map((idx) => palette[idx]);
  const remapped = new Map();
  for (let k = 0; k < sorted.length; k = k + 1) {
    const e = sorted[k];
    const key = ((e[0] << 24) | (e[1] << 16) | (e[2] << 8) | e[3]) >>> 0;
    remapped.set(key, k);
  }
  return { sorted, remapped };
}

function buildPlane(rgba, width, height, choice) {
  if (choice.kind === 'palette') {
    const plane = new Uint8Array(width * height);
    for (let i = 0, p = 0; i < rgba.length; i = i + 4, p = p + 1) {
      const key = ((rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3]) >>> 0;
      plane[p] = choice.seen.get(key);
    }
    return { plane, bpp: 1 };
  }
  if (choice.kind === 'grey') {
    const plane = new Uint8Array(width * height);
    for (let i = 0, p = 0; i < rgba.length; i = i + 4, p = p + 1) plane[p] = rgba[i];
    return { plane, bpp: 1 };
  }
  if (choice.kind === 'greyAlpha') {
    const plane = new Uint8Array(width * height * 2);
    for (let i = 0, p = 0; i < rgba.length; i = i + 4, p = p + 2) {
      plane[p] = rgba[i];
      plane[p + 1] = rgba[i + 3];
    }
    return { plane, bpp: 2 };
  }
  if (choice.kind === 'rgb') {
    const plane = new Uint8Array(width * height * 3);
    for (let i = 0, p = 0; i < rgba.length; i = i + 4, p = p + 3) {
      plane[p] = rgba[i];
      plane[p + 1] = rgba[i + 1];
      plane[p + 2] = rgba[i + 2];
    }
    return { plane, bpp: 3 };
  }
  return { plane: rgba, bpp: 4 };
}

function filterOneRow(plane, rowStart, prevStart, y, rowBytes, bpp, kind, scratch) {
  let score = 0;
  for (let x = 0; x < rowBytes; x = x + 1) {
    const cur = plane[rowStart + x];
    const leftV = x >= bpp ? plane[rowStart + x - bpp] : 0;
    const upV = y > 0 ? plane[prevStart + x] : 0;
    const upLeftV = y > 0 && x >= bpp ? plane[prevStart + x - bpp] : 0;
    let predict = 0;
    if (kind === 1) predict = leftV;
    if (kind === 2) predict = upV;
    if (kind === 3) predict = (leftV + upV) >> 1;
    if (kind === 4) predict = paethPredictor(leftV, upV, upLeftV);
    const diff = (cur - predict) & 0xff;
    scratch[x] = diff;
    const signed = diff >= 128 ? diff - 256 : diff;
    score = score + (signed < 0 ? -signed : signed);
  }
  return score;
}

function filterRows(plane, width, height, bpp, fixedKind) {
  const rowBytes = width * bpp;
  const filtered = new Uint8Array(height * (rowBytes + 1));
  const scratch = new Uint8Array(rowBytes);
  const bestRow = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y = y + 1) {
    const rowStart = y * rowBytes;
    const prevStart = (y - 1) * rowBytes;
    if (fixedKind >= 0) {
      filterOneRow(plane, rowStart, prevStart, y, rowBytes, bpp, fixedKind, bestRow);
      const outStart = y * (rowBytes + 1);
      filtered[outStart] = fixedKind;
      filtered.set(bestRow, outStart + 1);
    }
    if (fixedKind < 0) {
      let bestScore = 0;
      let bestKind = 0;
      let firstTry = true;
      for (let kind = 0; kind < 5; kind = kind + 1) {
        const score = filterOneRow(plane, rowStart, prevStart, y, rowBytes, bpp, kind, scratch);
        if (firstTry === true || score < bestScore) {
          bestScore = score;
          bestKind = kind;
          bestRow.set(scratch);
          firstTry = false;
        }
      }
      const outStart = y * (rowBytes + 1);
      filtered[outStart] = bestKind;
      filtered.set(bestRow, outStart + 1);
    }
  }
  return filtered;
}

function heapPush(heap, node) {
  heap.push(node);
  let i = heap.length - 1;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (heap[parent].freq <= heap[i].freq) break;
    const tmp = heap[parent];
    heap[parent] = heap[i];
    heap[i] = tmp;
    i = parent;
  }
}

function heapPop(heap) {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length > 0) {
    heap[0] = last;
    let i = 0;
    for (;;) {
      const leftIdx = i * 2 + 1;
      const rightIdx = leftIdx + 1;
      let smallIdx = i;
      if (leftIdx < heap.length && heap[leftIdx].freq < heap[smallIdx].freq) smallIdx = leftIdx;
      if (rightIdx < heap.length && heap[rightIdx].freq < heap[smallIdx].freq) smallIdx = rightIdx;
      if (smallIdx === i) break;
      const tmp = heap[smallIdx];
      heap[smallIdx] = heap[i];
      heap[i] = tmp;
      i = smallIdx;
    }
  }
  return top;
}

function buildCodeLengths(freqs, maxLen) {
  const heap = [];
  let active = 0;
  for (let s = 0; s < freqs.length; s = s + 1) {
    if (freqs[s] > 0) {
      heapPush(heap, { freq: freqs[s], sym: s, left: null, right: null });
      active = active + 1;
    }
  }
  if (active === 0) return null;
  if (active === 1) {
    const lengths = new Int32Array(freqs.length);
    lengths[heap[0].sym] = 1;
    return lengths;
  }
  while (heap.length > 1) {
    const a = heapPop(heap);
    const b = heapPop(heap);
    heapPush(heap, { freq: a.freq + b.freq, sym: -1, left: a, right: b });
  }
  const lengths = new Int32Array(freqs.length);
  const walk = (node, depth) => {
    if (node.sym >= 0) {
      lengths[node.sym] = depth;
      return;
    }
    walk(node.left, depth + 1);
    walk(node.right, depth + 1);
  };
  walk(heap[0], 0);
  let worst = 0;
  for (let s = 0; s < lengths.length; s = s + 1) {
    if (lengths[s] > worst) worst = lengths[s];
  }
  if (worst > maxLen) return null;
  return lengths;
}

function canonicalCodes(lengths) {
  const codes = new Int32Array(lengths.length);
  let maxLen = 0;
  for (let s = 0; s < lengths.length; s = s + 1) {
    if (lengths[s] > maxLen) maxLen = lengths[s];
  }
  const blCount = new Int32Array(maxLen + 1);
  for (let s = 0; s < lengths.length; s = s + 1) {
    if (lengths[s] > 0) blCount[lengths[s]] = blCount[lengths[s]] + 1;
  }
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits = bits + 1) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let s = 0; s < lengths.length; s = s + 1) {
    if (lengths[s] > 0) {
      codes[s] = nextCode[lengths[s]];
      nextCode[lengths[s]] = nextCode[lengths[s]] + 1;
    }
  }
  return codes;
}

function reverseBits(code, len) {
  let rev = 0;
  for (let i = 0; i < len; i = i + 1) {
    rev = (rev << 1) | (code & 1);
    code = code >> 1;
  }
  return rev;
}

function lengthSymbolFor(matchLen) {
  for (let c = 28; c >= 0; c = c - 1) {
    if (matchLen >= LEN_BASE[c]) {
      return { code: 257 + c, extra: LEN_EXTRA[c], value: matchLen - LEN_BASE[c] };
    }
  }
  return { code: 257, extra: 0, value: 0 };
}

function distSymbolFor(dist) {
  for (let c = 29; c >= 0; c = c - 1) {
    if (dist >= DIST_BASE[c]) {
      return { code: c, extra: DIST_EXTRA[c], value: dist - DIST_BASE[c] };
    }
  }
  return { code: 0, extra: 0, value: 0 };
}

function hashTriple(data, pos) {
  return ((data[pos] << 16) ^ (data[pos + 1] << 8) ^ data[pos + 2]) & 0xffff;
}

function matchLengthAt(data, a, b, cap) {
  let len = 0;
  while (len < cap && data[a + len] === data[b + len]) len = len + 1;
  return len;
}

function chainBest(data, head, prevLink, pos, capLen) {
  const key = hashTriple(data, pos);
  let cand = head[key];
  let bestLen = 0;
  let bestDist = 0;
  let depth = 0;
  while (cand >= 0 && depth < MAX_CHAIN) {
    const dist = pos - cand;
    if (dist > 32768) break;
    const len = matchLengthAt(data, cand, pos, capLen);
    if (len > bestLen) {
      bestLen = len;
      bestDist = dist;
      if (len >= NICE_LEN) break;
    }
    cand = prevLink[cand];
    depth = depth + 1;
  }
  return { len: bestLen, dist: bestDist };
}

function insertPosition(data, head, prevLink, pos) {
  const key = hashTriple(data, pos);
  prevLink[pos] = head[key];
  head[key] = pos;
}

function tokenizeGreedy(filtered) {
  const n = filtered.length;
  const head = new Int32Array(65536).fill(-1);
  const prevLink = new Int32Array(n).fill(-1);
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  const toks = [];
  let i = 0;
  while (i < n) {
    if (i + 2 >= n) {
      while (i < n) {
        litFreq[filtered[i]] = litFreq[filtered[i]] + 1;
        toks.push({ lit: filtered[i] });
        i = i + 1;
      }
      break;
    }
    const capLen = Math.min(258, n - i);
    const found = chainBest(filtered, head, prevLink, i, capLen);
    let takeLen = found.len;
    let takeDist = found.dist;
    if (found.len >= 3 && found.len < 32) {
      insertPosition(filtered, head, prevLink, i);
      const capLen2 = Math.min(258, n - (i + 1));
      const found2 = chainBest(filtered, head, prevLink, i + 1, capLen2);
      if (found2.len > found.len) {
        litFreq[filtered[i]] = litFreq[filtered[i]] + 1;
        toks.push({ lit: filtered[i] });
        i = i + 1;
        continue;
      }
      takeLen = found.len;
      takeDist = found.dist;
    }
    if (found.len < 3 || found.len >= 32) insertPosition(filtered, head, prevLink, i);
    if (takeLen >= 3) {
      const ls = lengthSymbolFor(takeLen);
      const ds = distSymbolFor(takeDist);
      litFreq[ls.code] = litFreq[ls.code] + 1;
      distFreq[ds.code] = distFreq[ds.code] + 1;
      toks.push({ lit: -1, lenCode: ls.code, lenExtra: ls.extra, lenVal: ls.value, distCode: ds.code, distExtra: ds.extra, distVal: ds.value });
      for (let j = 1; j < takeLen; j = j + 1) {
        if (i + j + 2 < n) insertPosition(filtered, head, prevLink, i + j);
      }
      i = i + takeLen;
    }
    if (takeLen < 3) {
      litFreq[filtered[i]] = litFreq[filtered[i]] + 1;
      toks.push({ lit: filtered[i] });
      i = i + 1;
    }
  }
  litFreq[256] = litFreq[256] + 1;
  return { toks, litFreq, distFreq };
}

function makeBitWriter() {
  const outBytes = [];
  let bitBuf = 0;
  let bitCnt = 0;
  const putBits = (value, count) => {
    bitBuf = bitBuf | (value << bitCnt);
    bitCnt = bitCnt + count;
    while (bitCnt >= 8) {
      outBytes.push(bitBuf & 0xff);
      bitBuf = bitBuf >>> 8;
      bitCnt = bitCnt - 8;
    }
  };
  const finish = () => {
    if (bitCnt > 0) outBytes.push(bitBuf & 0xff);
    return new Uint8Array(outBytes);
  };
  return { putBits, finish };
}

function emitTokens(writer, toks, litCodes, litLengths, distCodes, distLengths) {
  for (const tok of toks) {
    if (tok.lit >= 0) {
      writer.putBits(reverseBits(litCodes[tok.lit], litLengths[tok.lit]), litLengths[tok.lit]);
    }
    if (tok.lit < 0) {
      writer.putBits(reverseBits(litCodes[tok.lenCode], litLengths[tok.lenCode]), litLengths[tok.lenCode]);
      if (tok.lenExtra > 0) writer.putBits(tok.lenVal, tok.lenExtra);
      writer.putBits(reverseBits(distCodes[tok.distCode], distLengths[tok.distCode]), distLengths[tok.distCode]);
      if (tok.distExtra > 0) writer.putBits(tok.distVal, tok.distExtra);
    }
  }
  writer.putBits(reverseBits(litCodes[256], litLengths[256]), litLengths[256]);
}

function fixedLitCode(sym) {
  if (sym <= 143) return { code: 0x30 + sym, len: 8 };
  if (sym <= 255) return { code: 0x190 + (sym - 144), len: 9 };
  if (sym <= 279) return { code: sym - 256, len: 7 };
  return { code: 0xc0 + (sym - 280), len: 8 };
}

function writeFixedBlock(parsed) {
  const writer = makeBitWriter();
  writer.putBits(1, 1);
  writer.putBits(1, 2);
  for (const tok of parsed.toks) {
    if (tok.lit >= 0) {
      const fc = fixedLitCode(tok.lit);
      writer.putBits(reverseBits(fc.code, fc.len), fc.len);
    }
    if (tok.lit < 0) {
      const fc = fixedLitCode(tok.lenCode);
      writer.putBits(reverseBits(fc.code, fc.len), fc.len);
      if (tok.lenExtra > 0) writer.putBits(tok.lenVal, tok.lenExtra);
      writer.putBits(reverseBits(tok.distCode, 5), 5);
      if (tok.distExtra > 0) writer.putBits(tok.distVal, tok.distExtra);
    }
  }
  const end = fixedLitCode(256);
  writer.putBits(reverseBits(end.code, end.len), end.len);
  return writer.finish();
}

function writeDynamicBlock(parsed) {
  const litLengths = buildCodeLengths(parsed.litFreq, 15);
  const distLengths = buildCodeLengths(parsed.distFreq, 15);
  if (litLengths === null || distLengths === null) return null;
  let litCount = 286;
  while (litCount > 257 && parsed.litFreq[litCount - 1] === 0 && litLengths[litCount - 1] === 0) litCount = litCount - 1;
  let distCount = 30;
  while (distCount > 1 && parsed.distFreq[distCount - 1] === 0 && distLengths[distCount - 1] === 0) distCount = distCount - 1;
  const allLengths = new Int32Array(litCount + distCount);
  allLengths.set(litLengths.subarray(0, litCount), 0);
  allLengths.set(distLengths.subarray(0, distCount), litCount);
  const clFreq = new Int32Array(19);
  const rle = [];
  let p = 0;
  while (p < allLengths.length) {
    const v = allLengths[p];
    if (v === 0) {
      let run = 0;
      while (p + run < allLengths.length && allLengths[p + run] === 0 && run < 138) run = run + 1;
      if (run >= 11) {
        const take = Math.min(run, 138);
        rle.push({ sym: 18, extra: 7, val: take - 11 });
        clFreq[18] = clFreq[18] + 1;
        p = p + take;
      }
      if (run < 11 && run >= 3) {
        rle.push({ sym: 17, extra: 3, val: run - 3 });
        clFreq[17] = clFreq[17] + 1;
        p = p + run;
      }
      if (run < 3) {
        for (let k = 0; k < run; k = k + 1) {
          rle.push({ sym: 0, extra: 0, val: 0 });
          clFreq[0] = clFreq[0] + 1;
        }
        p = p + run;
      }
    }
    if (v !== 0) {
      let run = 1;
      while (p + run < allLengths.length && allLengths[p + run] === v && run < 6) run = run + 1;
      if (run >= 3) {
        rle.push({ sym: v, extra: 0, val: 0 });
        clFreq[v] = clFreq[v] + 1;
        rle.push({ sym: 16, extra: 2, val: run - 3 });
        clFreq[16] = clFreq[16] + 1;
        p = p + run;
      }
      if (run < 3) {
        for (let k = 0; k < run; k = k + 1) {
          rle.push({ sym: v, extra: 0, val: 0 });
          clFreq[v] = clFreq[v] + 1;
        }
        p = p + run;
      }
    }
  }
  const clLengths = buildCodeLengths(clFreq, 7);
  if (clLengths === null) return null;
  let clCount = 19;
  while (clCount > 4 && clLengths[CL_ORDER[clCount - 1]] === 0) clCount = clCount - 1;
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  const clCodes = canonicalCodes(clLengths);
  const writer = makeBitWriter();
  writer.putBits(1, 1);
  writer.putBits(2, 2);
  writer.putBits(litCount - 257, 5);
  writer.putBits(distCount - 1, 5);
  writer.putBits(clCount - 4, 4);
  for (let k = 0; k < clCount; k = k + 1) writer.putBits(clLengths[CL_ORDER[k]], 3);
  for (const item of rle) {
    writer.putBits(reverseBits(clCodes[item.sym], clLengths[item.sym]), clLengths[item.sym]);
    if (item.extra > 0) writer.putBits(item.val, item.extra);
  }
  emitTokens(writer, parsed.toks, litCodes, litLengths, distCodes, distLengths);
  return writer.finish();
}

function wrapZlib(deflated, filtered) {
  const out = new Uint8Array(deflated.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(deflated, 2);
  const ad = adler32(filtered);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  const crcInput = new Uint8Array(4 + data.length);
  crcInput.set(out.subarray(4, 8), 0);
  crcInput.set(data, 4);
  view.setUint32(8 + data.length, crc32(crcInput));
  return out;
}

function encodePng(rgba, width, height) {
  const found = analysePixels(rgba);
  let choice = { kind: 'rgba', colourType: 6, seen: found.seen, palette: found.palette };
  if (found.greyFlag === true && found.opaqueFlag === true) choice = { kind: 'grey', colourType: 0, seen: found.seen };
  if (found.greyFlag === true && found.opaqueFlag === false && found.overLimit === false) choice = { kind: 'palette', colourType: 3, seen: found.seen, palette: found.palette };
  if (found.greyFlag === true && found.opaqueFlag === false && found.overLimit === true) choice = { kind: 'greyAlpha', colourType: 4, seen: found.seen };
  if (found.greyFlag === false && found.overLimit === false) choice = { kind: 'palette', colourType: 3, seen: found.seen, palette: found.palette };
  if (found.greyFlag === false && found.overLimit === true && found.opaqueFlag === true) choice = { kind: 'rgb', colourType: 2, seen: found.seen };
  if (choice.kind === 'palette') {
    const sorted = sortPaletteLuminance(choice.palette, choice.seen);
    choice = { kind: 'palette', colourType: 3, seen: sorted.remapped, palette: sorted.sorted };
  }
  const built = buildPlane(rgba, width, height, choice);
  const streams = [];
  streams.push(filterRows(built.plane, width, height, built.bpp, -1));
  for (let kind = 0; kind < 5; kind = kind + 1) streams.push(filterRows(built.plane, width, height, built.bpp, kind));
  let filtered = streams[0];
  let bestStream = deflateSync(streams[0], { level: 9, memLevel: 9 });
  for (let s = 1; s < streams.length; s = s + 1) {
    const zipped = deflateSync(streams[s], { level: 9, memLevel: 9 });
    if (zipped.length < bestStream.length) {
      filtered = streams[s];
      bestStream = zipped;
    }
  }
  const parsed = tokenizeGreedy(filtered);
  const dynRaw = writeDynamicBlock(parsed);
  if (dynRaw !== null) {
    const dynStream = wrapZlib(dynRaw, filtered);
    if (dynStream.length < bestStream.length) bestStream = dynStream;
  }
  if (dynRaw === null) {
    const fixedRaw = writeFixedBlock(parsed);
    const fixedStream = wrapZlib(fixedRaw, filtered);
    if (fixedStream.length < bestStream.length) bestStream = fixedStream;
  }
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = choice.colourType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts = [chunkBytes('IHDR', ihdr)];
  if (choice.kind === 'palette') {
    const plte = new Uint8Array(choice.palette.length * 3);
    const trns = [];
    for (let k = 0; k < choice.palette.length; k = k + 1) {
      plte[k * 3] = choice.palette[k][0];
      plte[k * 3 + 1] = choice.palette[k][1];
      plte[k * 3 + 2] = choice.palette[k][2];
      trns.push(choice.palette[k][3]);
    }
    parts.push(chunkBytes('PLTE', plte));
    let lastAlpha = -1;
    for (let k = trns.length - 1; k >= 0; k = k - 1) {
      if (trns[k] !== 255) {
        lastAlpha = k;
        break;
      }
    }
    if (lastAlpha >= 0) parts.push(chunkBytes('tRNS', new Uint8Array(trns.slice(0, lastAlpha + 1))));
  }
  parts.push(chunkBytes('IDAT', bestStream));
  parts.push(chunkBytes('IEND', new Uint8Array(0)));
  let total = 0;
  for (const part of parts) total = total + part.length;
  const png = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    png.set(part, at);
    at = at + part.length;
  }
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const finalPng = new Uint8Array(8 + png.length);
  finalPng.set(sig, 0);
  finalPng.set(png, 8);
  return finalPng;
}

const ids = readdirSync(INDIR).sort();
for (const id of ids) {
  const decoded = decodeStoredPng(new Uint8Array(readFileSync(join(INDIR, id, 'image.png'))));
  if (decoded.ok === false) throw new Error(id + ': ' + decoded.why);
  const png = encodePng(decoded.rgba, decoded.width, decoded.height);
  mkdirSync(join(OUTDIR, id), { recursive: true });
  writeFileSync(join(OUTDIR, id, 'image.png'), png);
}
