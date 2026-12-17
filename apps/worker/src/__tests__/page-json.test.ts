import { describe, expect, it } from 'vitest'

import {
  decodeJsString,
  parseYTMusicPageResponse,
} from '../utils/functions'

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
    .replace(/\//g, '\\/')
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
  it('decodes a string literal like JavaScript does', () => {
    const pieces = ['\\x22', '\\x5c', '\\x5C', '\\x7B', '\\x27', '\\xe9', '\\u0026', '\\\\', '\\/', '\\n', '\\"', 'x', 'u', '2', 'é', '$&', '"']
    for (const literal of samples(pieces, 5000)) {
      expect(decodeJsString(literal)).toBe(new Function(`return '${literal}'`)())
    }
  })

  it.each([
    "It's Ñandú 東京",
    'Song "Live" 3',
    'Say "Hi", Bob',
    '"Heroes"',
    'Me & You',
    'AC\\DC',
    'Ends with a backslash\\',
    'Literal \\x22 and \\u0026',
  ])('reads the title %s as it is', (title) => {
    expect(parseYTMusicPageResponse(page(history(title)))[0]).toMatchObject({
      title,
      artist: 'Artist',
      playedAt: 'Today',
    })
  })
})
