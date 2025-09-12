# Network & Console Capture Chrome Extension

A powerful Chrome extension that captures network requests, console logs, WebSocket frames, and runtime exceptions even when DevTools are closed.

## Features

### Core Capture Capabilities

- **Network Requests & Responses**: Capture all HTTP/HTTPS traffic with full request/response details
- **Console Logs**: Capture all console.\* methods (log, warn, error, info, debug, assert, trace, etc.)
- **WebSocket Frames**: Monitor both sent and received WebSocket messages
- **Runtime Exceptions**: Capture JavaScript errors and unhandled promise rejections
- **Background Capture**: Continue capturing even when popup is closed

### Smart Storage & Performance

- **Persistent Storage**: Uses chrome.storage.local with configurable limits
- **Batched Writes**: Efficient storage operations to reduce overhead
- **Size Limits**: Configurable truncation of large request/response bodies
- **Auto-Cleanup**: Automatic removal of old logs based on time and count limits
- **Quota Protection**: Handles Chrome storage quota limits gracefully

### Advanced UI Features

- **Live Popup Preview**: Shows last 10 logs with auto-refresh
- **Full Viewer Page**: Comprehensive log viewer with search, filter, and sort
- **Color-Coded Display**: Visual distinction for HTTP methods, status codes, and log types
- **Export Functionality**: Download logs as JSON with timestamp in filename
- **Options Page**: Comprehensive settings for all capture behavior

### Privacy & Security

- **Header Redaction**: Automatically redact sensitive headers (Authorization, cookies, API keys)
- **Domain Filtering**: Whitelist/blacklist domains to focus capture
- **Configurable Redaction**: Custom header redaction rules
- **Safe Injection**: Secure console capture without inline code injection

## Installation

1. Download or clone this repository
2. Open Chrome and navigate to `chrome://extensions/`
3. Enable "Developer mode" in the top right
4. Click "Load unpacked" and select the extension folder
5. The extension icon should appear in your toolbar

## Usage

### Basic Operation

1. Click the extension icon to open the popup
2. Click "Start Capture" to begin monitoring
3. Browse the web normally - all activity is captured in the background
4. Click "Stop Capture" when finished
5. Use "Export Logs" to download captured data

### Full Viewer

- Click "Full Viewer" in the popup for advanced log analysis
- Use filters to find specific requests or logs
- Click any log entry to view detailed information
- Navigate with keyboard shortcuts (Ctrl+R to refresh, Ctrl+F to search)

### Configuration

- Click "Options" to access comprehensive settings
- Configure storage limits, retention time, and body size limits
- Set up domain filtering and header redaction
- Customize capture behavior and export options

## File Structure

```
network-console-capture/
├── manifest.json          # Extension manifest (Manifest V3)
├── background.js          # Service worker for persistent capture
├── popup.html            # Popup UI
├── popup.js              # Popup controller
├── content_script.js     # Enhanced console capture
├── options.html          # Settings page
├── options.js            # Options controller
├── viewer.html           # Full log viewer
├── viewer.js             # Viewer controller
├── icons/                # Extension icons
│   ├── icon16.png
│   ├── icon48.png
│   └── icon128.png
└── README.md
```

## Technical Details

### Permissions Required

- `debugger`: Core functionality for network and console capture
- `storage`: Persistent log storage
- `downloads`: Export functionality
- `tabs`: Tab management and attachment
- `scripting`: Content script injection
- `activeTab`: Current tab access
- `<all_urls>`: Universal site access

### Storage Format

Logs are stored as JSON objects with the following structure:

```javascript
{
  id: "unique-log-id",
  type: "network_request|network_response|console_log|exception|websocket_*",
  tabId: 123,
  timestamp: 1234567890,
  // ... type-specific fields
}
```

### Browser Compatibility

- Chrome 88+ (Manifest V3 support)
- Chromium-based browsers (Edge, Brave, etc.)

## Configuration Options

### Storage & Performance

- **Max Log Records**: 100-50,000 (default: 5,000)
- **Retention Time**: 1-168 hours (default: 24 hours)
- **Max Body Size**: 1-1024 KB (default: 50 KB)
- **Batch Delay**: 100-10,000ms (default: 1 second)

### Domain Filtering

- **Whitelist Domains**: Only capture from specified domains
- **Blacklist Domains**: Never capture from specified domains

### Privacy Settings

- **Header Redaction**: Configurable list of headers to redact
- **Auto-Redact**: Built-in rules for cookies, auth headers, API keys

### Capture Options

- Toggle capture of request/response bodies, WebSocket frames, console logs, exceptions
- Export format options (JSON, CSV, HAR)

## Troubleshooting

### Common Issues

1. **Logs not appearing**: Ensure capture is started and debugger permissions are granted
2. **Storage quota exceeded**: Reduce max log count or retention time in options
3. **Missing network data**: Some requests may be blocked by CSP or CORS policies
4. **Extension not working**: Check that Manifest V3 is supported (Chrome 88+)

### Debug Mode

Enable debug mode by opening DevTools on the extension popup/options pages to see detailed error messages.

## Development

### Building from Source

No build process required - this is a pure JavaScript extension.

### Testing

1. Load the unpacked extension
2. Test on various websites with different request types
3. Verify storage limits and cleanup functionality
4. Test export/import of logs and settings

### Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Test thoroughly
5. Submit a pull request

## Privacy Policy

This extension:

- Only captures data from websites you visit while capture is active
- Stores all data locally in your browser (no external servers)
- Provides tools to redact sensitive information
- Allows you to clear all data at any time
- Does not transmit any data outside your browser

## License

MIT License - see LICENSE file for details.

## Support

For issues, feature requests, or questions:

1. Check the troubleshooting section above
2. Review existing GitHub issues
3. Create a new issue with detailed information

## Version History

### v1.0.0

- Initial release with full network and console capture
- Advanced filtering and search capabilities
- Comprehensive options and configuration
- Export functionality with multiple formats
- Privacy features with header redaction
- Background persistence and quota management
