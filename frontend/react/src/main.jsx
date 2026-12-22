import React from 'react';
import { createRoot } from 'react-dom/client';
import Walk from './Walk.jsx';
import './style.css';

createRoot(document.getElementById('root')).render(<Walk app={document.title} />);
