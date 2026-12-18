// api/lightroom-plugin.js — Generates & downloads a ready-to-install Adobe Lightroom Classic plugin (.lrplugin.zip)
// Zero external dependencies (pure Node CRC32 + STORE ZIP builder)

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xEDB88320 : 0);
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function buildZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, content } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const crc = crc32(dataBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, dataBuf);
    centralParts.push(central);
    offset += local.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

module.exports = async (req, res) => {
  const slug = String(req.query?.studio || 'nizar-studio').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'nizar-studio';
  const siteUrl = (process.env.SITE_URL || 'http://localhost:3000').replace(/\/$/, '');

  const infoLua = `return {
  LrSdkVersion = 10.0,
  LrSdkMinimumVersion = 6.0,
  LrToolkitIdentifier = 'us.weddingclicks.lightroom.${slug}',
  LrPluginName = 'WeddingClicks (${slug})',
  LrExportServiceProvider = {
    title = 'WeddingClicks Gallery Export',
    file = 'WeddingClicksExportServiceProvider.lua',
  },
  VERSION = { major = 1, minor = 0, revision = 0 },
}
`;

  const providerLua = `local LrHttp = import 'LrHttp'
local LrPathUtils = import 'LrPathUtils'
local LrFileUtils = import 'LrFileUtils'
local LrStringUtils = import 'LrStringUtils'
local LrView = import 'LrView'

local exportServiceProvider = {}

exportServiceProvider.exportPresetFields = {
  { key = 'gallerySet', default = 'Highlights' },
}

function exportServiceProvider.sectionsForTopOfDialog(f, propertyTable)
  return {
    {
      title = 'WeddingClicks Studio Export (${slug})',
      f:row {
        f:static_text { title = 'Photo Set / Folder:' },
        f:edit_field { value = LrView.bind 'gallerySet', width_in_chars = 24 },
      },
    },
  }
end

function exportServiceProvider.processRenderedPhotos(functionContext, exportContext)
  local exportSession = exportContext.exportSession
  local propertyTable = exportContext.propertyTable
  local endpoint = '${siteUrl}/api/gallery?action=storage_upload'

  for _, rendition in exportSession:renditions() do
    local success, pathOrMessage = rendition:waitForRender()
    if success then
      local fileData = LrFileUtils.readFile(pathOrMessage)
      local b64 = LrStringUtils.encodeBase64(fileData)
      local filename = LrPathUtils.leafName(pathOrMessage)
      local payload = string.format(
        '{"studioSlug":"${slug}","folderLabel":"%s","filename":"%s","mimeType":"image/jpeg","base64Data":"data:image/jpeg;base64,%s"}',
        propertyTable.gallerySet or 'Highlights',
        filename,
        b64
      )
      LrHttp.post(endpoint, payload, { { field = 'Content-Type', value = 'application/json' } })
    end
  end
end

return exportServiceProvider
`;

  const readmeTxt = `WeddingClicks Adobe Lightroom Classic Plugin (${slug})
=======================================================
1. Unzip this folder to get "WeddingClicks.lrplugin".
2. Open Adobe Lightroom Classic -> File -> Plug-in Manager -> Click "Add".
3. Select the "WeddingClicks.lrplugin" folder.
4. Choose "WeddingClicks Gallery Export" in the Export dialog to publish photos straight to your ${slug} storage partition (${siteUrl}).
`;

  const zipBuf = buildZip([
    { name: 'WeddingClicks.lrplugin/Info.lua', content: infoLua },
    { name: 'WeddingClicks.lrplugin/WeddingClicksExportServiceProvider.lua', content: providerLua },
    { name: 'WeddingClicks.lrplugin/README.txt', content: readmeTxt },
  ]);

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="WeddingClicks-${slug}.lrplugin.zip"`);
  res.statusCode = 200;
  res.end(zipBuf);
};
