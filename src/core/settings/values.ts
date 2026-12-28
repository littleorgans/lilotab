// Setting value enums shared between the settings schema and protocol parsers (06-data 4.1, 05-events 4.5).

export const SETTING_VALUES = {
  quickTap: ['flip', 'list'],
  holdDelayMs: [0, 50, 100, 200],
  tabOrder: ['recent', 'window'],
  onRelease: ['switch', 'keep'],
  theme: ['dark', 'light', 'system'],
  textSize: ['default', 'large'],
  reduceMotion: ['system', 'always', 'never'],
} as const;
