/**
 * Satori's default OG font can fetch unsupported pictographic glyphs dynamically.
 * Remove decorative symbols only in image previews; preserve ordinary language text.
 */
export function sanitizeOgDescription(value: string): string {
  return value
    .replaceAll(/[\p{So}\p{Sk}]/gu, ' ')
    .replaceAll(/\uFE0e|\uFE0f|\u200d/gu, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim()
}

const arabicScript = /\p{Script_Extensions=Arabic}/u
const fallbackDescription = 'Claude Code plugin repository'

export async function renderOgDescription(value: string, render: (description: string) => Response): Promise<Response> {
  const description = sanitizeOgDescription(value).slice(0, 220) || fallbackDescription
  const image = render(description)
  if (!arabicScript.test(description)) return image

  // ImageResponse shapes text lazily. Finish the stream before Next commits its headers.
  try {
    return new Response(await image.arrayBuffer(), image)
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'lookupType: 5 - substFormat: 3 is not yet supported') throw error
    return render(fallbackDescription)
  }
}
