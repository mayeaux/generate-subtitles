const fs = require('fs-extra');
const path = require('path');
const { TwelveLabs } = require('twelvelabs-js');

const l = console.log;

// Opt-in TwelveLabs Pegasus transcription backend.
// Selected when the chosen "model" is "pegasus" (see routes/transcribe.js).
// Pegasus is a video-understanding model: it transcribes the spoken audio of a
// video and we prompt it to return a WebVTT subtitle file with timestamps,
// which we then write to the same .vtt/.srt/.txt files Whisper would produce so
// the rest of the pipeline (translation, file moving, websockets) is unchanged.

const apiKey = process.env.TWELVELABS_API_KEY;
// Reuse an existing Pegasus-enabled index if one is provided, otherwise we
// create a throwaway index on the fly.
const configuredIndexId = process.env.TWELVELABS_INDEX_ID;

const VTT_PROMPT = 'Transcribe the spoken audio of this video into a WebVTT subtitle file. ' +
  'Output ONLY valid WebVTT: the first line must be "WEBVTT", followed by a blank line, ' +
  'then one cue per spoken segment. Each cue is a timestamp line in the format ' +
  'HH:MM:SS.mmm --> HH:MM:SS.mmm on its own line, followed by the spoken text on the next line, ' +
  'then a blank line. Do not add any commentary, headings, or notes outside the WebVTT cues.';

function getClient () {
  if (!apiKey) {
    throw new Error('TWELVELABS_API_KEY is not set. Add it to your environment to use the Pegasus transcription backend.');
  }
  return new TwelveLabs({ apiKey });
}

async function poll (fn, { intervalMs = 5000, timeoutMs = 1000 * 60 * 30 } = {}) {
  const startedAt = Date.now();
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const result = await fn();
    if (result) return result;
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('TwelveLabs Pegasus job timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// Ensure there is a Pegasus-enabled index to work with.
async function resolveIndexId (client) {
  if (configuredIndexId) return configuredIndexId;

  const index = await client.indexes.create({
    indexName: `generate-subtitles-pegasus-${Date.now()}`,
    models: [{ modelName: 'pegasus1.2', modelOptions: ['visual', 'audio'] }],
  });
  if (!index.id) throw new Error('Failed to create a TwelveLabs index');
  return index.id;
}

// Upload the local media file and index it with Pegasus, returning the indexed
// asset id that can be analyzed.
async function uploadAndIndex (client, indexId, uploadedFilePath) {
  const asset = await client.assets.create({
    method: 'direct',
    file: fs.createReadStream(uploadedFilePath),
  });
  if (!asset.id) throw new Error('Failed to create a TwelveLabs asset');

  // Files up to 200MB are processed synchronously; larger ones need polling.
  await poll(async () => {
    const a = await client.assets.retrieve(asset.id);
    if (a.status === 'failed') throw new Error(`TwelveLabs asset processing failed: ${asset.id}`);
    return a.status === 'ready';
  });

  let indexedAsset = await client.indexes.indexedAssets.create(indexId, { assetId: asset.id });
  if (!indexedAsset.id) throw new Error('Failed to index TwelveLabs asset');

  await poll(async () => {
    indexedAsset = await client.indexes.indexedAssets.retrieve(indexId, indexedAsset.id);
    if (indexedAsset.status === 'failed') throw new Error('TwelveLabs indexing failed');
    return indexedAsset.status === 'ready';
  });

  return indexedAsset.id;
}

// Pegasus occasionally wraps its answer in a ```vtt fenced block; strip that.
function cleanVtt (text) {
  let vtt = (text || '').trim();
  vtt = vtt.replace(/^```[a-zA-Z]*\n?/, '').replace(/```$/, '').trim();

  // Pegasus sometimes prepends an SRT-style cue number on the line before a
  // timestamp; WebVTT cue identifiers are optional and these confuse the SRT
  // conversion, so drop any standalone numeric line that sits right above a
  // timestamp line.
  const lines = vtt.split(/\r?\n/);
  const cleaned = lines.filter((line, i) => {
    const isStrayNumber = /^\d+$/.test(line.trim());
    const next = (lines[i + 1] || '').trim();
    return !(isStrayNumber && /-->/.test(next));
  });
  vtt = cleaned.join('\n').trim();

  if (!vtt.startsWith('WEBVTT')) {
    vtt = `WEBVTT\n\n${vtt}`;
  }
  return `${vtt}\n`;
}

// Minimal WebVTT -> SRT conversion: number the cues and use comma decimal separators.
function vttToSrt (vtt) {
  const lines = vtt.split(/\r?\n/);
  let srt = '';
  let cueNumber = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === 'WEBVTT' || line.trim() === '') continue;

    const timestampMatch = line.match(/(\d{2}:\d{2}:\d{2})[.,](\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2})[.,](\d{3})/);
    if (timestampMatch) {
      cueNumber++;
      const [, start, startMs, end, endMs] = timestampMatch;
      srt += `${cueNumber}\n${start},${startMs} --> ${end},${endMs}\n`;
    } else {
      srt += `${line}\n`;
      // blank line after each text block
      const next = lines[i + 1];
      if (next === undefined || next.trim() === '' || /\d{2}:\d{2}:\d{2}/.test(next)) {
        srt += '\n';
      }
    }
  }
  return srt.trim() + '\n';
}

// Plain text: just the spoken lines, no timestamps or cue headers.
function vttToTxt (vtt) {
  return vtt
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      if (t === '' || t === 'WEBVTT') return false;
      if (/-->/.test(t)) return false;
      if (/^\d+$/.test(t)) return false; // stray cue numbers
      return true;
    })
    .join('\n')
    .trim() + '\n';
}

// Main entry point. Produces the same .vtt/.srt/.txt files Whisper would,
// at transcriptions/<uploadGeneratedFilename>/<uploadFolderFileName>.<ext>,
// so the existing completion pipeline can take over unchanged.
async function transcribeWithPegasus ({ uploadedFilePath, uploadGeneratedFilename, uploadFolderFileName }) {
  const client = getClient();

  const indexId = await resolveIndexId(client);
  l(`[pegasus] using index ${indexId}`);

  const indexedAssetId = await uploadAndIndex(client, indexId, uploadedFilePath);
  l(`[pegasus] indexed asset ${indexedAssetId}, analyzing...`);

  const result = await client.analyze({ videoId: indexedAssetId, prompt: VTT_PROMPT, temperature: 0.1 });
  const vtt = cleanVtt(result.data);

  const outputDir = path.join('transcriptions', uploadGeneratedFilename);
  await fs.ensureDir(outputDir);

  const base = path.join(outputDir, uploadFolderFileName);
  await fs.writeFile(`${base}.vtt`, vtt, 'utf8');
  await fs.writeFile(`${base}.srt`, vttToSrt(vtt), 'utf8');
  await fs.writeFile(`${base}.txt`, vttToTxt(vtt), 'utf8');

  l('[pegasus] transcription files written');
}

module.exports = {
  transcribeWithPegasus,
  // exported for unit testing (no network)
  cleanVtt,
  vttToSrt,
  vttToTxt,
};
