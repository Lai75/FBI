const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');
const { PHOTOS_DIR, THUMBS_DIR } = require('./db');

async function processUploadedPhoto(storedName) {
  const srcPath = path.join(PHOTOS_DIR, storedName);
  if (!storedName || !fs.existsSync(srcPath)) {
    return { width: null, height: null, thumb_name: null };
  }

  try {
    const meta = await sharp(srcPath).metadata();
    let width = meta.width || null;
    let height = meta.height || null;
    // EXIF orientation 5..8 swaps width and height after rotation
    if (meta.orientation && meta.orientation >= 5 && meta.orientation <= 8 && width && height) {
      const tmp = width;
      width = height;
      height = tmp;
    }

    const thumbName = `${crypto.randomUUID()}.webp`;
    const thumbPath = path.join(THUMBS_DIR, thumbName);

    await sharp(srcPath)
      .rotate()
      .resize({ width: 480, withoutEnlargement: true })
      .webp({ quality: 78 })
      .toFile(thumbPath);

    return { width, height, thumb_name: thumbName };
  } catch (err) {
    console.warn('[media] 缩略图生成失败，将回退使用原图：', storedName, err.message);
    return { width: null, height: null, thumb_name: null };
  }
}

function clonePhotoFiles(storedName, thumbName) {
  const ext = path.extname(storedName || '') || '.jpg';
  const newStored = `${crypto.randomUUID()}${ext}`;
  const srcPhoto = path.join(PHOTOS_DIR, storedName);
  const dstPhoto = path.join(PHOTOS_DIR, newStored);
  if (fs.existsSync(srcPhoto)) {
    fs.copyFileSync(srcPhoto, dstPhoto);
  }

  let newThumb = null;
  if (thumbName) {
    const srcThumb = path.join(THUMBS_DIR, thumbName);
    if (fs.existsSync(srcThumb)) {
      newThumb = `${crypto.randomUUID()}.webp`;
      fs.copyFileSync(srcThumb, path.join(THUMBS_DIR, newThumb));
    }
  }
  return { stored_name: newStored, thumb_name: newThumb };
}

module.exports = {
  processUploadedPhoto,
  clonePhotoFiles,
};
