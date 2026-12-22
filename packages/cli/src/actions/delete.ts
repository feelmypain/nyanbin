import { findNote } from '../utils/utils.js'

export async function deleteNoteByLink(input: URL | string, deleteToken: string): Promise<void> {
  const { api, id } = await findNote(input)
  await api.deleteNote(id, deleteToken)
}
