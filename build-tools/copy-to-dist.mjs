import {resolve} from 'path'
import fs from 'fs'

import transformFiles from './transform-files.mjs'

import pkg from "../globals.js";
const {Dir} = pkg;

function copyDir({
  filename,
  sourcePath,
  destinationPath
}) {
  const filePath = resolve(sourcePath, filename)
  const newFilePath = resolve(destinationPath, filename)

  fs.copyFileSync(filePath, newFilePath)
}

// static --> dist
transformFiles({
  sourcePath: Dir.static,
  options: {destination: Dir.dist},
  fileTransformer: copyDir
})

// favicons --> dist
transformFiles({
  sourcePath: Dir.favicons,
  options: {destination: Dir.dist},
  fileTransformer: copyDir
})
