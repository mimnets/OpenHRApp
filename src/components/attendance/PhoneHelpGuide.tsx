import React from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

/** Step-by-step guides for allowing location and camera on different platforms */
export const PhoneHelpGuide: React.FC<{ onClose: () => void }> = ({ onClose }) => createPortal(
  <div className="fixed inset-0 z-[10000] bg-black/60 backdrop-blur-sm flex items-end sm:items-center justify-center animate-in fade-in duration-200" onClick={onClose}>
    <div
      className="bg-white rounded-t-3xl sm:rounded-3xl w-full sm:max-w-md max-h-[85vh] overflow-y-auto shadow-2xl animate-in slide-in-from-bottom-4 duration-300"
      onClick={e => e.stopPropagation()}
    >
      <div className="sticky top-0 bg-white rounded-t-3xl px-6 pt-5 pb-3 border-b border-slate-100 flex items-center justify-between">
        <h3 className="text-sm font-bold text-slate-800">How to Allow Location and Camera</h3>
        <button onClick={onClose} className="w-8 h-8 rounded-full bg-slate-100 flex items-center justify-center">
          <X size={14} className="text-slate-500" />
        </button>
      </div>

      <div className="px-6 py-4 space-y-5 text-xs text-slate-600 leading-relaxed">
        {/* Android Chrome / PWA */}
        <div>
          <p className="text-[10px] font-bold text-slate-800 uppercase tracking-wider mb-2">Android (Chrome / PWA)</p>
          <ol className="list-decimal list-inside space-y-1.5">
            <li>Open <strong>Settings &gt; Location</strong> and turn it <strong>ON</strong></li>
            <li>Go to <strong>Settings &gt; Apps &gt; Chrome</strong> (or the app name)</li>
            <li>Tap <strong>Permissions &gt; Location &gt; Allow</strong></li>
            <li>If using PWA: also check <strong>Settings &gt; Apps &gt; Open HR &gt; Permissions &gt; Location</strong></li>
            <li>Still blocked? Open <strong>Chrome &gt; Settings &gt; Site settings &gt; Location</strong>, find this site and set it to <strong>Allow</strong></li>
            <li>Return to the app and tap <strong>Retry</strong></li>
          </ol>
        </div>

        {/* Brands that add their own permission and battery settings */}
        <div>
          <p className="text-[10px] font-bold text-slate-800 uppercase tracking-wider mb-2">Xiaomi, Huawei, Honor, Oppo, Realme, OnePlus, Vivo</p>
          <ol className="list-decimal list-inside space-y-1.5">
            <li>Open <strong>Settings &gt; Apps</strong> and find <strong>Chrome</strong> (or the app name). On some phones it is under <strong>Manage apps</strong> or <strong>App management</strong></li>
            <li>Open <strong>Permissions</strong> and allow both <strong>Location</strong> and <strong>Camera</strong></li>
            <li>In Location, turn on <strong>Precise location</strong> if you see it</li>
            <li>Turn <strong>battery saver</strong> off while you check in</li>
            <li>No Google services on the phone? Stand near a window or outside, because only GPS works</li>
            <li>Use <strong>Chrome</strong> if the phone&apos;s own browser does not work</li>
          </ol>
        </div>

        {/* Camera */}
        <div>
          <p className="text-[10px] font-bold text-slate-800 uppercase tracking-wider mb-2">Camera does not open</p>
          <ol className="list-decimal list-inside space-y-1.5">
            <li>Close other apps that use the camera, such as video calls</li>
            <li>Check that camera access is on in the phone&apos;s quick settings or privacy settings</li>
            <li>In Chrome, open <strong>Settings &gt; Site settings &gt; Camera</strong> and allow this site</li>
            <li>Tap <strong>Retry</strong>, or tap <strong>Take Photo</strong> to use the phone&apos;s camera app</li>
          </ol>
        </div>

        {/* iOS Safari / PWA */}
        <div>
          <p className="text-[10px] font-bold text-slate-800 uppercase tracking-wider mb-2">iPhone / iPad (Safari / PWA)</p>
          <ol className="list-decimal list-inside space-y-1.5">
            <li>Open <strong>Settings &gt; Privacy &amp; Security &gt; Location Services</strong> and turn it <strong>ON</strong></li>
            <li>Scroll down and tap <strong>Safari Websites</strong> (or the PWA name)</li>
            <li>Select <strong>While Using the App</strong> or <strong>Always</strong></li>
            <li>Return to the app and tap <strong>Retry</strong></li>
          </ol>
        </div>

        {/* Desktop Chrome */}
        <div>
          <p className="text-[10px] font-bold text-slate-800 uppercase tracking-wider mb-2">Desktop Chrome</p>
          <ol className="list-decimal list-inside space-y-1.5">
            <li>Click the <strong>lock/tune icon</strong> in the address bar</li>
            <li>Find <strong>Location</strong> and set it to <strong>Allow</strong></li>
            <li>Reload the page or tap <strong>Retry</strong></li>
          </ol>
        </div>

        <p className="text-[10px] text-slate-400 pt-2 border-t border-slate-100">
          Tip: If location still doesn't work, try turning Wi-Fi ON — it helps with indoor positioning.
        </p>
      </div>
    </div>
  </div>,
  document.body
);
