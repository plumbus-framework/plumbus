import { z } from '@plumbus/core/zod';

export const httpUrl = z.string().refine((value) => {
  if (!URL.canParse(value)) return false;
  const protocol = new URL(value).protocol;
  return protocol === 'http:' || protocol === 'https:';
}, 'must be an absolute http(s) URL');
