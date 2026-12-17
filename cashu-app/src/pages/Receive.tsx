import { useLocation, useNavigate } from 'react-router-dom';
import { ReceiveFromScreen } from '../features/receive/ReceiveFromScreen';
import { useWalletStore } from '../store/wallet';

interface ReceiveRouteState {
  mintUrl?: string | null;
}

export function ReceivePage() {
  const navigate = useNavigate();
  const location = useLocation();
  const state = (location.state ?? null) as ReceiveRouteState | null;
  const mintBalances = useWalletStore((s) => s.mintBalances);
  const mints = Object.keys(mintBalances);
  const preferred = state?.mintUrl || localStorage.getItem('preferred_mint_url');
  const mintUrl = preferred && mints.includes(preferred) ? preferred : mints[0] || null;

  return (
    <ReceiveFromScreen
      mintUrl={mintUrl}
      onBack={() => (window.history.state?.idx > 0 ? navigate(-1) : navigate('/'))}
    />
  );
}
