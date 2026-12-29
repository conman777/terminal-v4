import { expect, it } from 'vitest';
import { githubCloneRepository } from './githubClone';

it.each([
  'git clone https://github.com/Acme/dot.shop.git',
  'gh repo clone Acme/dot.shop',
  'https://github.com/Acme/dot.shop/',
  'git clone git@github.com:Acme/dot.shop.git',
])('extracts only the GitHub repository from %s', input => {
  expect(githubCloneRepository(input)).toBe('Acme/dot.shop');
});

it.each([
  'git clone --config x=y https://github.com/acme/shop',
  'gh repo clone acme/shop;echo',
  'git clone https://other.example/acme/shop',
  'https://github.com/acme/shop?token=demo',
  'https://github.com/acme/..',
  'git clone https://github.com/acme/shop\nls',
  'github.com/foo/bar',
  'acme/shop',
])('does not offer to clone %s', input => {
  expect(githubCloneRepository(input)).toBeNull();
});
