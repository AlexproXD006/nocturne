/** The photo a person picks, as a centred square JPEG small enough to upload from anywhere. */
export const AVATAR_SIZE = 512

export function squareCrop(width: number, height: number): { x: number; y: number; side: number } {
  const side = Math.min(width, height)
  return { x: (width - side) / 2, y: (height - side) / 2, side }
}

/** Rejects when the browser cannot decode the file. */
export async function avatarFromFile(file: Blob): Promise<Blob> {
  const url = URL.createObjectURL(file)
  try {
    // An <img> applies the camera's rotation and, on Apple devices, also reads HEIC.
    const img = new Image()
    img.src = url
    await img.decode()
    const { x, y, side } = squareCrop(img.naturalWidth, img.naturalHeight)
    if (side < 1) throw new Error('empty image')
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = AVATAR_SIZE
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('no canvas')
    ctx.fillStyle = '#0d1220'
    ctx.fillRect(0, 0, AVATAR_SIZE, AVATAR_SIZE)
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(img, x, y, side, side, 0, 0, AVATAR_SIZE, AVATAR_SIZE)
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.9))
    if (!blob) throw new Error('no blob')
    return blob
  } finally {
    URL.revokeObjectURL(url)
  }
}
