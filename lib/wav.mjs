// dsh-listen — just enough WAV arithmetic for the Host half.
//
// The page hands back a finished 16 kHz mono 16-bit WAV, so the Host only needs
// to sanity-check it: a header that does not parse means the capture path broke,
// and reporting a duration the bytes do not support would be a lie.

/** Wrap raw s16le PCM in a 44-byte WAV container. */
export function pcmToWav(pcm, sampleRate = 16_000, channels = 1) {
  const data = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm)
  const bytes = Buffer.alloc(44 + data.length)
  bytes.write('RIFF', 0, 'ascii')
  bytes.writeUInt32LE(36 + data.length, 4)
  bytes.write('WAVE', 8, 'ascii')
  bytes.write('fmt ', 12, 'ascii')
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(channels, 22)
  bytes.writeUInt32LE(sampleRate, 24)
  bytes.writeUInt32LE(sampleRate * channels * 2, 28)
  bytes.writeUInt16LE(channels * 2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36, 'ascii')
  bytes.writeUInt32LE(data.length, 40)
  data.copy(bytes, 44)
  return bytes
}

/** Parse the fmt/data chunks of a PCM WAV buffer. Returns null when it is not one. */
export function wavInfo(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) return null
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return null
  let offset = 12
  let format = null
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ' && body + 16 <= buffer.length) {
      format = {
        audioFormat: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bitsPerSample: buffer.readUInt16LE(body + 14),
      }
    }
    if (id === 'data') {
      const bytes = Math.min(size, buffer.length - body)
      const frameBytes = format ? Math.max(1, (format.bitsPerSample / 8) * format.channels) : 2
      return {
        ...(format ?? { audioFormat: 1, channels: 1, sampleRate: 16000, bitsPerSample: 16 }),
        dataBytes: bytes,
        frames: Math.floor(bytes / frameBytes),
        durationMs: format && format.sampleRate > 0
          ? Math.round((Math.floor(bytes / frameBytes) / format.sampleRate) * 1000)
          : null,
        truncated: bytes < size,
      }
    }
    offset = body + size + (size % 2)
  }
  return null
}

/** Media type for one of our own recordings, or an audio file a caller named. */
export function audioMime(path) {
  const lower = String(path).toLowerCase()
  if (lower.endsWith('.wav')) return 'audio/wav'
  if (lower.endsWith('.mp3')) return 'audio/mpeg'
  if (lower.endsWith('.m4a') || lower.endsWith('.mp4')) return 'audio/mp4'
  if (lower.endsWith('.flac')) return 'audio/flac'
  if (lower.endsWith('.ogg') || lower.endsWith('.oga') || lower.endsWith('.opus')) return 'audio/ogg'
  if (lower.endsWith('.webm')) return 'audio/webm'
  if (lower.endsWith('.aac')) return 'audio/aac'
  return 'application/octet-stream'
}
