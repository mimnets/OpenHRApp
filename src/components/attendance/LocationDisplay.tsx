
import React, { useState } from 'react';
import { MapPin, RefreshCw, AlertTriangle, ChevronDown, ChevronUp } from 'lucide-react';
import { PhoneHelpGuide } from './PhoneHelpGuide';

interface Props {
  location: { lat: number; lng: number; address: string } | null;
  isLocating: boolean;
  error?: string | null;
  onRetry: () => void;
}

export const LocationDisplay: React.FC<Props> = ({ location, isLocating, error, onRetry }) => {
  const [showHelp, setShowHelp] = useState(false);
  const [showError, setShowError] = useState(true);

  // Successful state — compact pill on the camera overlay
  if (location && !error) {
    return (
      <div className="mt-3 px-3 py-1.5 bg-black/60 backdrop-blur-md rounded-xl flex items-center gap-1.5 pointer-events-auto cursor-pointer" onClick={onRetry}>
        <MapPin size={10} className="text-rose-400" />
        <span className="text-[8px] font-semibold text-white uppercase tracking-wider">
          {location.address}
        </span>
      </div>
    );
  }

  // Loading state
  if (isLocating) {
    return (
      <div className="mt-3 px-3 py-1.5 bg-black/60 backdrop-blur-md rounded-xl flex items-center gap-1.5">
        <RefreshCw size={10} className="text-blue-400 animate-spin" />
        <span className="text-[8px] font-semibold text-white uppercase tracking-wider">
          Detecting location...
        </span>
      </div>
    );
  }

  // Error or waiting state — show actionable error with retry + help
  return (
    <>
      <div className="mt-3 flex flex-col items-center gap-1.5 pointer-events-auto">
        {/* Error message (collapsible) */}
        {error && showError && (
          <div className="px-3 py-2 bg-red-500/90 backdrop-blur-md rounded-xl max-w-[240px]">
            <div className="flex items-start gap-1.5">
              <AlertTriangle size={10} className="text-white mt-0.5 shrink-0" />
              <span className="text-[7px] font-medium text-white leading-tight">
                {error}
              </span>
            </div>
          </div>
        )}

        {/* Action buttons */}
        <div className="flex items-center gap-1.5">
          <button
            onClick={onRetry}
            className="px-3 py-1.5 bg-blue-500/90 backdrop-blur-md rounded-xl flex items-center gap-1.5 active:scale-95 transition-transform"
          >
            <RefreshCw size={9} className="text-white" />
            <span className="text-[8px] font-semibold text-white uppercase tracking-wider">
              Retry Location
            </span>
          </button>

          <button
            onClick={() => setShowHelp(true)}
            className="px-3 py-1.5 bg-white/20 backdrop-blur-md rounded-xl flex items-center gap-1"
          >
            <span className="text-[8px] font-semibold text-white/80 uppercase tracking-wider">
              Help
            </span>
          </button>

          {error && (
            <button
              onClick={() => setShowError(!showError)}
              className="w-6 h-6 bg-white/10 backdrop-blur-md rounded-lg flex items-center justify-center"
            >
              {showError ? <ChevronUp size={10} className="text-white/60" /> : <ChevronDown size={10} className="text-white/60" />}
            </button>
          )}
        </div>
      </div>

      {showHelp && <PhoneHelpGuide onClose={() => setShowHelp(false)} />}
    </>
  );
};
