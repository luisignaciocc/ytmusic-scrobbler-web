import { describe, expect, it } from 'vitest'

import { planScrobbles, type SavedSong } from '../utils/dedupe'

const row = (title: string, overrides: Partial<SavedSong> = {}): SavedSong => ({
  id: 'row-1',
  title,
  artist: 'Artist',
  album: 'Album',
  isVideo: false,
  arrayPosition: 1,
  maxArrayPosition: 1,
  ...overrides,
})
const entry = (title: string, overrides = {}) => ({
  title,
  artist: 'Artist',
  album: 'Album',
  ...overrides,
})

describe('rows saved with JSON escapes left in', () => {
  it.each([
    ['Song \\"Live\\"', 'Song "Live"'],
    ['Me \\u0026 You', 'Me & You'],
  ])('matches %s with the song and stores the clean title', (saved, title) => {
    const plan = planScrobbles([entry(title)], [row(saved)], { firstTimeLimit: null })
    expect(plan.listens[0].scrobble).toBe(false)
    expect(plan.listens[0].writes[0]).toMatchObject({ id: 'row-1', data: { title } })
    expect(plan.deleteIds).toEqual([])
  })

  it('matches escapes in the artist and the album of a row without isVideo', () => {
    const plan = planScrobbles(
      [entry('Song', { artist: 'A & B', album: 'The "Best"' })],
      [row('Song', { artist: 'A \\u0026 B', album: 'The \\"Best\\"', isVideo: null })],
      { firstTimeLimit: null },
    )
    expect(plan.listens[0].scrobble).toBe(false)
  })

  it.each(['AC\\DC', 'a\\nb', 'Literal \\u0026'])(
    'keeps the real backslash of %s: it is not scrobbled again',
    (title) => {
      const plan = planScrobbles([entry(title)], [row(title)], { firstTimeLimit: null })
      expect(plan.listens[0].scrobble).toBe(false)
      expect(plan.deleteIds).toEqual([])
    },
  )
})
