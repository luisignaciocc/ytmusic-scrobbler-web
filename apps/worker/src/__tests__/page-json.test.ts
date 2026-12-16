import { describe, expect, it } from 'vitest'

import {
  decodeHexString,
  parseYTMusicPageResponse,
  sanitizeJsonString,
} from '../utils/functions'

// The straightforward versions the optimized ones must match.
function referenceDecode(text: string): string {
  return text.replace(/\\x([0-9A-Fa-f]{2})/g, (_, hex) =>
    String.fromCharCode(parseInt(hex, 16)),
  )
}

function referenceSanitize(text: string): string {
  let result = ''
  let stringChar = ''
  let escapeNext = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (escapeNext) {
      escapeNext = false
    } else if (char === '\\') {
      escapeNext = true
    } else if (!stringChar) {
      if (char === '"' || char === "'") stringChar = char
    } else if (char === stringChar) {
      const next = text.slice(i + 1).trimStart()[0]
      if (next === undefined || ',}]:'.includes(next)) stringChar = ''
      else result += '\\'
    }
    result += char
  }
  return result
}

// Repeatable pseudo-random strings made of the given pieces.
function* samples(pieces: string[], count: number) {
  let seed = 42
  const random = (max: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return Math.floor((seed / 2147483648) * max)
  }
  for (let n = 0; n < count; n++) {
    yield Array.from({ length: 1 + random(14) }, () => pieces[random(pieces.length)]).join('')
  }
}

function page(entry: unknown): string {
  const data = JSON.stringify(entry)
    .replace(/\\/g, '\\\\')
    .replace(/[{}[\]"'=&]/g, (char) => `\\x${char.charCodeAt(0).toString(16)}`)
  return `initialData.push({path: '\\/guide', data: '\\x7b\\x7d'});initialData.push({path: '\\/browse', data: '${data}'});`
}

function history(title: string) {
  const column = (text: string, navigationEndpoint: unknown) => ({
    musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text, navigationEndpoint }] } },
  })
  const item = {
    musicResponsiveListItemRenderer: {
      flexColumns: [
        column(title, { watchEndpoint: { videoId: 'v' } }),
        column('Artist', {
          browseEndpoint: {
            browseEndpointContextSupportedConfigs: {
              browseEndpointContextMusicConfig: { pageType: 'MUSIC_PAGE_TYPE_ARTIST' },
            },
          },
        }),
      ],
    },
  }
  const contents = [
    { musicShelfRenderer: { title: { runs: [{ text: 'Today' }] }, contents: [item] } },
  ]
  return {
    contents: {
      singleColumnBrowseResultsRenderer: {
        tabs: [{ tabRenderer: { content: { sectionListRenderer: { contents } } } }],
      },
    },
  }
}

describe('reading the JSON embedded in the history page', () => {
  it('decodes hex escapes like a single pass over the text', () => {
    const pieces = ['\\x22', '\\x5c', '\\x5C', '\\x7b', '\\x7B', '\\x27', '\\x3d', '\\xe9', '\\x', '\\', 'x', '2', '5', 'c', 'é', '$&']
    for (const text of samples(pieces, 5000)) {
      expect(decodeHexString(text)).toBe(referenceDecode(text))
    }
  })

  it('escapes stray quotes like a character by character copy', () => {
    const pieces = ['"', "'", '\\', ',', ':', '{', '}', '[', ']', ' ', '\n', 'a', '東']
    for (const text of samples(pieces, 5000)) {
      expect(sanitizeJsonString(text)).toBe(referenceSanitize(text))
    }
  })

  it('leaves valid JSON untouched', () => {
    const json = JSON.stringify({ a: 'say "hi", you\\', b: ["it's", { c: '}]:,' }] }, null, 1)
    expect(sanitizeJsonString(json)).toBe(json)
  })

  it('reads the songs, with or without quotes in a title', () => {
    expect(parseYTMusicPageResponse(page(history("It's Ñandú 東京")))[0]).toMatchObject({
      title: "It's Ñandú 東京",
      artist: 'Artist',
      playedAt: 'Today',
    })
    expect(parseYTMusicPageResponse(page(history('Song "Live" 3')))).toHaveLength(1)
  })
})
