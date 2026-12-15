const express = require('express')
const multer = require('multer')
const cors = require('cors')
const ffmpeg = require('fluent-ffmpeg')
const fs = require('fs')
const path = require('path')

const app = express()
app.use(cors())
app.use(express.json())

const WORKER = 'https://muddy-star-f97f.lokojagrocerymall.workers.dev'
const UPLOAD_DIR = '/tmp/uploads'
const OUT_DIR = '/tmp/outputs'
fs.mkdirSync(UPLOAD_DIR, { recursive: true })
fs.mkdirSync(OUT_DIR, { recursive: true })

const jobs = {}
const upload = multer({ dest: UPLOAD_DIR, limits: { fileSize: 2 * 1024 * 1024 * 1024 } })

function getDuration(file) {
  return new Promise((res, rej) => {
    ffmpeg.ffprobe(file, (err, data) => {
      if (err) return rej(err)
      res(data.format.duration || 60)
    })
  })
}

function getVideoInfo(file) {
  return new Promise((res, rej) => {
    ffmpeg.ffprobe(file, (err, data) => {
      if (err) return rej(err)
      const v = data.streams.find(s => s.codec_type === 'video') || {}
      res({ width: v.width || 0, height: v.height || 0, bitrate: parseInt(data.format.bit_rate || 0) })
    })
  })
}

function extractAudioChunk(input, start, dur, out) {
  return new Promise((res, rej) => {
    ffmpeg(input).seekInput(start).duration(dur).outputOptions(['-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le']).save(out)
      .on('end', res).on('error', rej)
  })
}

function cutClip(input, start, end, out, bitrate) {
  return new Promise((res, rej) => {
    ffmpeg(input).seekInput(start).duration(end - start)
      .outputOptions(['-c', 'copy', '-avoid_negative_ts', 'make_zero'])
      .save(out).on('end', res).on('error', () => {
        ffmpeg(input).seekInput(start).duration(end - start)
          .outputOptions([`-b:v`, `${bitrate}`, '-c:a', 'aac', '-b:a', '128k'])
          .save(out).on('end', res).on('error', rej)
      })
  })
}

async function processJob(jobId, filePath) {
  try {
    jobs[jobId].status = 'working'; jobs[jobId].message = 'Getting video info...'; jobs[jobId].progress = 5
    const duration = await getDuration(filePath)
    const info = await getVideoInfo(filePath)
    const target = Math.min(600, Math.max(120, Math.round(duration * 0.25)))
    const origBitrate = Math.max(150000, Math.min(800000, info.bitrate || 500000))

    jobs[jobId].message = `Transcribing ${Math.round(duration/60)} mins...`; jobs[jobId].progress = 10
    const totalChunks = Math.ceil(duration / 30)
    let transcript = ''
    for (let i = 0; i < totalChunks; i++) {
      const start = i * 30
      const wavPath = `/tmp/chunk-${jobId}-${i}.wav`
      await extractAudioChunk(filePath, start, 30, wavPath)
      const wav = fs.readFileSync(wavPath)
      const r = await fetch(`${WORKER}/transcribe`, { method: 'POST', body: wav })
      const d = await r.json()
      const text = d.text || d.result?.text || ''
      if (text.trim()) transcript += `\n[${start}s-${start+30}s] ${text}`
      try { fs.unlinkSync(wavPath) } catch {}
      jobs[jobId].progress = 10 + Math.round((i / totalChunks) * 50)
      jobs[jobId].message = `Transcribing ${i+1}/${totalChunks}...`
    }

    jobs[jobId].message = 'Picking best moments...'; jobs[jobId].progress = 65
    const numClips = Math.max(3, Math.round(target / 40))
    const pickRes = await fetch(`${WORKER}/pick`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        transcript: transcript.slice(0, 10000),
        targetSeconds: target,
        numClips,
        clipSeconds: 40,
        instruction: `Pick ${numClips} clips, total about ${target} seconds. Each clip MUST start at beginning of a sentence and end when it fully finishes. Never cut mid-sentence. Prefer HIGH energy, clear speech, shouting, singing, laughter.`
      })
    })
    const pickData = await pickRes.json()
    const pickText = pickData.response || pickData.result?.response || JSON.stringify(pickData)
    const m = pickText.match(/\{[\s\S]*\}/)
    let clips = []
    try { clips = JSON.parse(m[0]).clips || [] } catch {}
    if (!clips.length) {
      for (let k = 0; k < numClips; k++) { const s = Math.floor(duration * (k + 0.5) / numClips); clips.push({ start: s, end: Math.min(duration, s + 40) }) }
    }
    clips = clips.sort((a,b) => a.start - b.start)

    jobs[jobId].message = 'Cutting highlight...'; jobs[jobId].progress = 80
    const clipFiles = []
    for (let i = 0; i < clips.length; i++) {
      const out = `/tmp/clip-${jobId}-${i}.mp4`
      await cutClip(filePath, Math.floor(clips[i].start), Math.floor(clips[i].end), out, origBitrate)
      clipFiles.push(out)
      jobs[jobId].progress = 80 + Math.round((i / clips.length) * 15)
    }

    const listPath = `/tmp/list-${jobId}.txt`
    fs.writeFileSync(listPath, clipFiles.map(f => `file '${f}'`).join('\n'))
    const finalPath = path.join(OUT_DIR, `${jobId}.mp4`)
    await new Promise((res, rej) => {
      ffmpeg().input(listPath).inputOptions(['-f', 'concat', '-safe', '0'])
        .outputOptions(['-c', 'copy']).save(finalPath).on('end', res).on('error', rej)
    })

    clipFiles.forEach(f => { try { fs.unlinkSync(f) } catch {} })
    try { fs.unlinkSync(listPath) } catch {}
    try { fs.unlinkSync(filePath) } catch {}

    const stat = fs.statSync(finalPath)
    jobs[jobId] = { status: 'done', progress: 100, message: 'Done', highlightDuration: clips.reduce((s,c)=>s+(c.end-c.start),0), highlightSize: stat.size, file: finalPath }
  } catch (e) {
    jobs[jobId] = { status: 'error', error: e.message }
    console.error(e)
  }
}

app.post('/process', upload.single('video'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No video' })
  const jobId = Date.now().toString()
  jobs[jobId] = { status: 'working', message: 'Starting...', progress: 0 }
  processJob(jobId, req.file.path)
  res.json({ jobId })
})

app.get('/status/:jobId', (req, res) => {
  const j = jobs[req.params.jobId]
  if (!j) return res.status(404).json({ error: 'Job not found' })
  res.json(j)
})

app.get('/download/:jobId', (req, res) => {
  const j = jobs[req.params.jobId]
  if (!j || j.status !== 'done') return res.status(404).send('Not ready')
  res.download(j.file, 'highlight.mp4')
})

const PORT = process.env.PORT || 10000
app.listen(PORT, () => console.log('Server on', PORT))
