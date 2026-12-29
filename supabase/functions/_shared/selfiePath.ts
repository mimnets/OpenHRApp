// Same as src/utils/selfiePath.ts. Edge Functions cannot import from src.
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Whether the cleanup may delete this photo for this attendance record. The path is text that a
 * browser wrote, so it must not lead to another record's photo. Records copied from the old system
 * have folders that are not record ids of this one.
 */
export const isOwnSelfiePath = (recordId: string, path: string): boolean => {
  const folder = path.trim().split('/')[0];
  return folder === recordId || !UUID.test(folder);
};
