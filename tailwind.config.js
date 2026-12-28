/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./*.{js,ts,jsx,tsx}",
    "./components/**/*.{js,ts,jsx,tsx}",
    "./services/**/*.{js,ts,jsx,tsx}",
    "./utils/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      fontFamily: {
        sans: ['"Plus Jakarta Sans"', '"Noto Sans SC"', 'system-ui', '-apple-system', 'sans-serif'],
        serif: ['"Cormorant Garamond"', '"Noto Serif SC"', '"Songti SC"', 'Georgia', 'serif'],
        mono: ['"IBM Plex Mono"', 'ui-monospace', 'SFMono-Regular', 'Menlo', 'monospace'],
      },
      colors: {
        paper: {
          DEFAULT: '#FFFFFF',
          desk: '#F5F5F5',
          tint: '#F2F2F2',
          active: '#EBEBEB',
        },
        ink: {
          DEFAULT: '#0A0A0A',
          secondary: '#3A3A3A',
          muted: '#636363',
          subtle: '#767676',
        },
        rule: {
          DEFAULT: '#D9D9D9',
          subtle: '#E8E8E8',
          strong: '#0A0A0A',
        },
      },
    },
  },
  plugins: [],
};
