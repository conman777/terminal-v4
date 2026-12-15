import { screen, within } from '@testing-library/react';

// Workspace apps (Browser, Files, Preview, Ideas, ...) are buttons on the sidebar's icon rail.
export async function openSidebarApp(name) {
  const rail = await screen.findByRole('button', { name: /^(Hide|Show) threads$/ }).then(toggle => toggle.closest('.pro-sidebar-rail'));
  return within(rail).getByRole('button', { name });
}
