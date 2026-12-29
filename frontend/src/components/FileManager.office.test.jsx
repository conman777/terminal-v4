import { it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { zipSync, strToU8 } from 'fflate';
import { FileManager } from './FileManager';
import { apiFetch, apiGet } from '../utils/api';

vi.mock('../utils/api', () => ({ apiGet: vi.fn(), apiFetch: vi.fn() }));

it('opens a macro-enabled Word file as inert, escaped text in Files', async () => {
  const bytes = zipSync({
    'word/document.xml': strToU8('<document><p><t>&lt;img src="a"&gt;</t></p></document>'),
    'word/vbaProject.bin': strToU8('macro content'),
  });
  apiGet.mockResolvedValue({ path: '/demo', items: [{ name: 'example.docm', type: 'file', size: bytes.length }] });
  apiFetch.mockResolvedValue(new Response(bytes));
  render(<FileManager isOpen initialPath="/demo" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Open example.docm' }));
  expect(await screen.findByText('<img src="a">')).toBeInTheDocument();
  expect(screen.getByRole('dialog').querySelector('img')).toBeNull();
  expect(screen.getByRole('dialog')).not.toHaveTextContent('macro content');
  expect(apiFetch).toHaveBeenCalledTimes(1);
});
