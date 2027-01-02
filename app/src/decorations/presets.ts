import type { DecorationShape } from '../project/model';

export const DECORATION_GROUPS = {
  common: ['line', 'motion', 'rays', 'sparkle', 'speed_lines', 'heart', 'steam', 'speech_bubble'],
  action: ['line', 'motion', 'speed_lines', 'swoosh', 'vibration', 'impact', 'dust'],
  emotion: ['sparkle', 'sparkle_cluster', 'heart', 'surprise', 'sweat', 'dizzy', 'anger'],
  scene: ['breeze', 'steam', 'raindrops', 'ripples', 'leaves', 'cloud', 'snowflake'],
  speech: ['rays', 'speech_bubble', 'thought_bubble', 'shout_bubble', 'whisper_bubble', 'music_note'],
} as const satisfies Record<string, readonly DecorationShape[]>;

/** Use these same paths for the picker, SVG preview, and raster export. */
export const DECORATION_PATHS: Record<DecorationShape, string> = {
  line: 'M 8 50 Q 49 41 92 50',
  motion: 'M 7 54 Q 43 29 82 38 M 18 70 Q 48 52 93 55',
  rays: 'M 24 63 L 8 39 M 49 52 L 46 20 M 71 64 L 91 39',
  sparkle: 'M 51 7 Q 55 40 91 49 Q 57 53 50 92 Q 46 57 9 50 Q 45 44 51 7 Z',

  speed_lines: 'M 13 58 L 59 33 M 21 76 L 87 39 M 62 76 L 87 62',
  swoosh: 'M 16 70 C 39 84 72 77 82 56 C 90 37 76 23 59 19 M 55 32 L 59 19 L 72 17',
  vibration: 'M 28 22 L 17 37 L 29 49 L 16 64 L 29 79 M 72 22 L 83 36 L 72 51 L 84 65 L 71 79',
  impact: 'M 46 14 L 61 34 L 84 22 L 76 44 L 88 53 L 72 63 L 80 83 L 57 73 L 45 86 L 36 68 L 15 74 L 24 52 L 12 40 L 34 37 Z',
  dust: 'M 23 73 C 15 69 19 58 27 59 C 23 49 35 42 43 47 C 46 33 63 32 69 45 C 82 42 88 58 80 65 C 86 68 80 75 74 74 M 12 83 L 31 83 M 43 77 L 56 77 M 20 35 L 28 38 M 78 29 L 85 25',

  sparkle_cluster: 'M 44 29 Q 48 48 67 53 Q 49 56 43 77 Q 40 58 22 53 Q 39 48 44 29 Z M 73 16 Q 75 26 85 28 Q 75 30 73 40 Q 71 31 61 28 Q 70 26 73 16 Z M 74 67 Q 75 75 84 77 Q 76 79 74 87 Q 72 80 64 77 Q 73 75 74 67 Z',
  heart: 'M 50 83 C 41 74 14 58 14 37 C 14 18 36 16 50 34 C 64 16 86 18 86 37 C 86 58 59 74 50 83 Z',
  surprise: 'M 50 24 L 51 57 M 51 73 L 51 75 M 24 29 L 31 44 M 76 31 L 70 46',
  sweat: 'M 41 19 C 34 36 22 49 23 63 C 24 74 33 81 43 80 C 54 80 61 72 61 62 C 61 48 48 34 41 19 Z M 73 30 C 68 41 63 46 63 52 C 63 59 68 63 74 63 C 81 63 86 57 85 51 C 85 45 78 39 73 30 Z',
  dizzy: 'M 71 38 C 57 26 27 26 19 42 C 10 61 43 72 65 64 C 84 58 83 47 70 45 C 54 40 37 46 36 54 C 35 61 45 61 49 57 M 76 15 L 79 23 L 88 25 L 80 30 L 77 38 L 73 30 L 66 26 L 73 23 Z',
  anger: 'M 30 18 Q 42 20 41 33 L 40 39 L 31 38 Q 18 38 18 28 M 70 18 Q 58 20 59 33 L 60 39 L 69 38 Q 82 38 82 28 M 18 70 Q 19 58 32 60 L 40 61 L 41 69 Q 42 80 30 82 M 82 70 Q 81 58 68 60 L 60 61 L 59 69 Q 58 80 70 82',

  breeze: 'M 13 45 C 31 39 53 43 67 38 C 80 34 76 19 65 21 C 60 22 57 27 60 30 M 19 62 C 38 62 52 54 74 56 C 91 58 87 77 75 75 C 70 75 68 72 68 68',
  steam: 'M 26 82 C 14 70 37 59 25 48 C 15 38 31 30 26 20 M 51 81 C 38 68 63 55 50 43 C 39 33 57 24 52 14 M 75 82 C 64 72 86 60 75 50 C 65 40 81 31 76 22',
  raindrops: 'M 30 19 L 24 33 M 56 13 L 50 28 M 82 23 L 75 39 M 38 45 L 30 64 M 66 38 L 56 59 M 84 53 L 76 72 M 23 70 L 17 84 M 54 70 L 48 85',
  ripples: 'M 63 52 C 63 58 35 58 35 52 C 35 46 63 46 63 52 Z M 27 44 C 43 36 77 38 77 51 C 77 64 36 70 21 58 M 17 36 C 43 26 87 33 87 51 C 87 68 42 77 13 63',
  leaves: 'M 19 64 C 16 47 30 30 57 29 C 54 52 40 70 19 64 Z M 13 73 L 42 43 M 58 70 C 59 53 71 50 86 54 C 84 70 74 79 58 70 Z M 54 80 L 73 62',
  cloud: 'M 26 72 C 14 72 12 56 23 51 C 20 39 32 31 42 36 C 48 18 70 22 73 40 C 87 39 91 56 80 61 C 85 69 77 74 67 73 Z',
  snowflake: 'M 50 13 V 87 M 18 31 L 82 69 M 18 69 L 82 31 M 42 18 L 50 26 L 58 18 M 42 82 L 50 74 L 58 82 M 21 41 L 30 38 L 29 29 M 71 71 L 70 62 L 79 59 M 21 59 L 30 62 L 29 71 M 71 29 L 70 38 L 79 41',

  speech_bubble: 'M 28 63 C 10 60 11 28 31 22 C 45 16 69 18 80 27 C 91 36 89 56 76 63 C 67 68 55 69 44 68 L 26 84 L 31 65 Z',
  thought_bubble: 'M 30 62 C 19 65 11 54 18 45 C 15 32 27 25 38 29 C 42 17 61 16 67 28 C 81 25 89 36 84 47 C 90 56 80 67 70 63 C 61 72 45 69 30 62 Z M 28 74 A 5 5 0 1 0 28 84 A 5 5 0 1 0 28 74 Z M 15 84 A 2 2 0 1 0 15 88 A 2 2 0 1 0 15 84 Z',
  shout_bubble: 'M 23 59 L 12 49 L 25 40 L 17 24 L 35 28 L 43 14 L 54 25 L 69 16 L 74 31 L 88 35 L 81 48 L 87 60 L 71 64 L 76 85 L 57 69 L 43 76 L 38 63 L 24 71 Z',
  whisper_bubble: 'M 20 53 Q 15 46 18 39 M 21 31 Q 26 24 34 23 M 43 21 Q 50 20 58 21 M 67 24 Q 75 25 80 31 M 84 38 Q 87 45 84 51 M 79 58 Q 74 64 65 65 M 55 67 Q 46 67 39 66 M 31 64 Q 26 63 24 60 M 70 68 L 75 81 L 61 75',
  music_note: 'M 40 67 C 40 59 22 60 20 70 C 17 80 36 82 40 72 V 29 L 76 21 V 58 C 76 51 59 53 57 62 C 54 72 73 73 76 63 M 40 40 L 76 32',
};
