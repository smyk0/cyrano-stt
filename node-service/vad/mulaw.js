'use strict';

// G.711 mu-law -> 16-bit signed PCM decode. Verified byte-for-byte against
// Python's audioop.ulaw2lin (the stdlib reference used by the Python stack)
// across all 256 possible input bytes before trusting this in the pipeline.

function mulawDecodeSample(uByteIn) {
  const uByte = ~uByteIn & 0xff;
  const sign = uByte & 0x80;
  const exponent = (uByte >> 4) & 0x07;
  const mantissa = uByte & 0x0f;
  let sample = ((mantissa << 3) + 0x84) << exponent;
  sample -= 0x84;
  return sign ? -sample : sample;
}

function mulawDecode(buffer) {
  const out = Buffer.alloc(buffer.length * 2);
  for (let i = 0; i < buffer.length; i++) {
    out.writeInt16LE(mulawDecodeSample(buffer[i]), i * 2);
  }
  return out;
}

module.exports = { mulawDecode, mulawDecodeSample };
