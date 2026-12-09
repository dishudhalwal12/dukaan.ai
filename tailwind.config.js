import forms from '@tailwindcss/forms';
import containerQueries from '@tailwindcss/container-queries';

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx,js,jsx}'],
  theme: {
    extend: {
      colors: {
        brand: {
          black: '#000000',
          dark: '#1A1A1A',
          accent: '#E6E6FA',
          accentHover: '#D8D8F0',
          neutral: '#737373',
          light: '#F5F5F5',
          white: '#FFFFFF',
          success: '#4ADE80',
          warning: '#FBBF24',
          error: '#F87171',
        },
      },
      fontFamily: {
        sans: ['Noto Sans', 'sans-serif'],
        manrope: ['Manrope', 'sans-serif'],
      },
    },
  },
  plugins: [forms, containerQueries],
};
