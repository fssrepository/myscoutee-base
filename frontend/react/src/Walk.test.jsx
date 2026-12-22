import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import Walk from './Walk.jsx';

test('the sample shows the host app and starts with an open invitation', () => {
  const html = renderToStaticMarkup(<Walk app="Templates" />);
  expect(html).toContain('<strong>Templates</strong>');
  expect(html).toContain('4 going');
  expect(html).toContain('Join hike');
  expect(html).not.toContain('Leave hike');
});
