import React from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/instrument-serif/latin-400.css';
import '@fontsource/instrument-serif/latin-400-italic.css';
import '@fontsource/dm-sans/latin-400.css';
import '@fontsource/dm-sans/latin-500.css';
import '@fontsource/dm-sans/latin-600.css';
import '@fontsource/dm-sans/latin-700.css';
import App from './App';
import './styles.css';
import { isAndroid } from './native';

if (isAndroid) document.documentElement.classList.add('native-android');

createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
