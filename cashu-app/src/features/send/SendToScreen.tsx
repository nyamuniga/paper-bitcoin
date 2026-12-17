import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowRight,
  Banknote,
  Bitcoin,
  BookUser,
  ChevronRight,
  Coins,
  Link2,
  Phone,
  Search,
  Star,
  User,
  X,
  Zap,
} from 'lucide-react';
import { toast } from 'react-hot-toast';
import { PageHeader } from '../../components/shared/PageHeader';
import { PaymentPageLayout } from '../../components/shared/PaymentPageLayout';
import { IconButton } from '../../components/shared/IconButton';
import { AddressBookPickerModal } from '../../components/addressBook/AddressBookPickerModal';
import { useAddressBookStore } from '../../store/addressBookStore';
import { warmMintCache } from '../../hooks/useBitcoin';
import { validateLnurlPay } from '../../hooks/useLnurlValidation';
import type { Contact } from '../../types/addressBook';
import { readClipboardText } from '../../utils/clipboard';
import {
  classifySendDestination,
  formatAddressSnippet,
  formatPhoneDisplay,
  getContactInitials,
  sortAndFilterContacts,
  type SendDestination,
} from '../../services/sendDestination';
import './SendTo.css';

export interface SendToScreenProps {
  mintUrl: string | null;
  onBack: () => void;
}

export const SendToScreen: React.FC<SendToScreenProps> = ({ mintUrl, onBack }) => {
  const navigate = useNavigate();
  const contacts = useAddressBookStore((s) => s.contacts);
  const [inputValue, setInputValue] = useState('');
  const [showAddressBook, setShowAddressBook] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (mintUrl) warmMintCache(mintUrl);
  }, [mintUrl]);

  const destination = useMemo(() => classifySendDestination(inputValue), [inputValue]);
  const isSearchMode = destination.kind === 'search';
  const filteredContacts = useMemo(
    () => sortAndFilterContacts(contacts, isSearchMode ? destination.query : ''),
    [contacts, isSearchMode, destination],
  );

  const goToDestination = (target: SendDestination) => {
    switch (target.kind) {
      case 'momo-phone':
        navigate('/cash-out', {
          state: { mintUrl, initialPhone: target.phone },
        });
        return;
      case 'lightning-address':
        void validateLnurlPay(target.address);
        navigate('/send-bitcoin', {
          state: { mintUrl, invoice: target.address, direct: true },
        });
        return;
      case 'lnurl':
        void validateLnurlPay(target.lnurl);
        navigate('/send-bitcoin', {
          state: { mintUrl, invoice: target.lnurl, direct: true },
        });
        return;
      case 'lightning-invoice':
        navigate('/send-bitcoin', {
          state: {
            mintUrl,
            invoice: target.invoice,
            amountSats: target.amountSats ?? undefined,
            direct: true,
          },
        });
        return;
      case 'onchain':
        navigate('/send-bitcoin', {
          state: {
            mintUrl,
            invoice: target.fallbackLightning ?? target.address,
            amountSats: target.amountSats ?? undefined,
            direct: true,
          },
        });
        return;
      case 'ecash-request':
        navigate('/send-ecash', {
          state: { mintUrl, ecashRequest: target.request },
        });
        return;
      case 'nostr-pubkey':
        navigate('/send-ecash', {
          state: { mintUrl, ecashPubkey: target.pubkey },
        });
        return;
      case 'incoming-ecash':
        navigate('/receive-ecash', {
          state: { mintUrl, ecashToken: target.token },
        });
        return;
      default:
        return;
    }
  };

  const handleSelectContact = (contact: Contact) => {
    const classified = classifySendDestination(contact.value);
    if (classified.kind !== 'empty' && classified.kind !== 'search') {
      goToDestination(classified);
      return;
    }
    if (contact.type === 'momo') {
      navigate('/cash-out', {
        state: { mintUrl, initialPhone: contact.value },
      });
      return;
    }
    navigate('/send-bitcoin', {
      state: { mintUrl, invoice: contact.value, direct: true },
    });
  };

  const handlePaste = async () => {
    try {
      const text = await readClipboardText();
      if (!text || !text.trim()) {
        toast.error('Clipboard is empty');
        return;
      }
      setInputValue(text.trim());
      inputRef.current?.focus();
    } catch {
      toast.error('Unable to read clipboard');
    }
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (destination.kind !== 'empty' && destination.kind !== 'search') {
      goToDestination(destination);
      return;
    }
    if (destination.kind === 'search' && filteredContacts.length === 1) {
      handleSelectContact(filteredContacts[0]);
    }
  };

  const detectedCard = (() => {
    switch (destination.kind) {
      case 'momo-phone':
        return {
          icon: <Phone size={20} />,
          title: `Send to ${destination.formattedPhone}`,
          subtitle: 'Mobile Money number detected',
        };
      case 'lightning-address':
        return {
          icon: <Zap size={20} />,
          title: `Send to ${destination.address}`,
          subtitle: 'Lightning address detected',
        };
      case 'lnurl':
        return {
          icon: <Zap size={20} />,
          title: `Send to ${formatAddressSnippet(destination.lnurl, 14, 8)}`,
          subtitle: 'LNURL payment link detected',
        };
      case 'lightning-invoice':
        return {
          icon: <Zap size={20} />,
          title:
            destination.amountSats && destination.amountSats > 0
              ? `Pay ₿${destination.amountSats.toLocaleString()} invoice`
              : 'Pay Lightning invoice',
          subtitle: formatAddressSnippet(destination.invoice, 16, 10),
        };
      case 'onchain':
        return {
          icon: <Bitcoin size={20} />,
          title:
            destination.amountSats && destination.amountSats > 0
              ? `Send ₿${destination.amountSats.toLocaleString()} to address`
              : `Send to ${formatAddressSnippet(destination.address, 14, 8)}`,
          subtitle: destination.fallbackLightning
            ? 'Bitcoin URI with Lightning option'
            : 'On-chain Bitcoin address detected',
        };
      case 'ecash-request':
        return {
          icon: <Coins size={20} />,
          title: 'Pay Ecash Request',
          subtitle: formatAddressSnippet(destination.request, 14, 8),
        };
      case 'nostr-pubkey':
        return {
          icon: <User size={20} />,
          title: `Send locked ecash to ${formatAddressSnippet(destination.pubkey, 12, 8)}`,
          subtitle: 'Nostr public key detected',
        };
      case 'incoming-ecash':
        return {
          icon: <Coins size={20} />,
          title: 'Claim this Ecash token instead',
          subtitle: 'Looks like an incoming token — tap to receive it',
        };
      default:
        return null;
    }
  })();

  const renderContactBadge = (contact: Contact) => {
    if (contact.type === 'momo') return <Phone size={10} />;
    if (contact.type === 'onchain') return <Bitcoin size={10} />;
    return <Zap size={10} />;
  };

  const formatContactSubtitle = (contact: Contact) => {
    if (contact.type === 'momo') return formatPhoneDisplay(contact.value);
    if (contact.type === 'onchain') return formatAddressSnippet(contact.value, 14, 8);
    return contact.value;
  };

  return (
    <>
      <PaymentPageLayout
        className="send-to-page"
        bodyClassName="send-to-body"
        bodyLabel="Send to recipient"
        header={
          <PageHeader
            title="Send to"
            sticky={false}
            className="send-to-header"
            onBack={onBack}
          />
        }
      >
        {/* Unified Destination Input */}
        <form onSubmit={handleSubmit} className="flex flex-col gap-3 shrink-0">
          <div className="send-to-input-row">
            <div className="send-to-input-shell">
              <Search size={18} className="text-on-surface-variant shrink-0" aria-hidden="true" />
              <input
                ref={inputRef}
                type="text"
                value={inputValue}
                onChange={(e) => setInputValue(e.target.value)}
                placeholder="0788..., you@bit-notes.com, bc1..., creqA..."
                aria-label="Recipient name, phone number, Lightning address, on-chain address, or invoice"
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="send-to-input-field"
              />
              {inputValue ? (
                <IconButton
                  type="button"
                  aria-label="Clear recipient"
                  className="w-8 h-8 rounded-lg inline-flex items-center justify-center text-on-surface-variant hover:text-on-surface hover:bg-surface-container-highest transition-colors cursor-pointer shrink-0"
                  onClick={() => {
                    setInputValue('');
                    inputRef.current?.focus();
                  }}
                >
                  <X size={16} />
                </IconButton>
              ) : (
                <button
                  type="button"
                  onClick={() => void handlePaste()}
                  className="send-to-paste-btn"
                >
                  Paste
                </button>
              )}
            </div>
            <IconButton
              type="button"
              aria-label="Open Address Book"
              title="Address Book"
              className="send-to-action-btn"
              onClick={() => setShowAddressBook(true)}
            >
              <BookUser size={20} />
            </IconButton>
          </div>

          {detectedCard && (
            <button
              type="button"
              onClick={() => goToDestination(destination)}
              className="send-to-detected-card"
            >
              <span className="send-to-option-icon" aria-hidden="true">
                {detectedCard.icon}
              </span>
              <span className="flex-1 min-w-0">
                <span className="block text-[15px] font-semibold text-on-surface truncate">
                  {detectedCard.title}
                </span>
                <span className="block text-[12px] text-on-surface-variant truncate mt-0.5">
                  {detectedCard.subtitle}
                </span>
              </span>
              <ArrowRight size={18} className="text-primary shrink-0" aria-hidden="true" />
            </button>
          )}
        </form>

        {/* Send Cash Link & Print Paper Note options */}
        <section aria-label="Other send options" className="flex flex-col gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => navigate('/send-ecash', { state: { mintUrl } })}
            className="send-to-option-card"
          >
            <span className="send-to-option-icon" aria-hidden="true">
              <Link2 size={20} />
            </span>
            <span className="flex-1 min-w-0">
              <span className="block text-[15px] font-semibold text-on-surface">
                Send Cash Link
              </span>
              <span className="block text-[12px] text-on-surface-variant mt-0.5">
                Share a link or ecash token with anyone
              </span>
            </span>
            <ChevronRight size={18} className="text-on-surface-variant shrink-0" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => navigate('/issue', { state: { mintUrl } })}
            className="send-to-option-card"
          >
            <span className="send-to-option-icon" aria-hidden="true">
              <Banknote size={20} />
            </span>
            <span className="flex-1 min-w-0">
              <span className="block text-[15px] font-semibold text-on-surface">
                Print Paper Note
              </span>
              <span className="block text-[12px] text-on-surface-variant mt-0.5">
                Create a physical Bitcoin note
              </span>
            </span>
            <ChevronRight size={18} className="text-on-surface-variant shrink-0" aria-hidden="true" />
          </button>
        </section>

        {/* Recent Contacts */}
        <section aria-label="Recent contacts" className="send-to-contacts-section">
          <div className="flex items-center justify-between px-1 shrink-0">
            <h2 className="text-[12px] font-semibold uppercase tracking-wider text-on-surface-variant">
              {isSearchMode ? 'Matching Contacts' : 'Recent Contacts'}
            </h2>
            <Link
              to="/address-book"
              className="text-[12px] font-semibold text-primary hover:underline"
            >
              {contacts.length > 0 ? 'Manage' : 'Add contact'}
            </Link>
          </div>

          <div className="send-to-contacts-scroll">
            {filteredContacts.length > 0 ? (
              <ul className="flex flex-col gap-1 list-none p-0 m-0">
                {filteredContacts.map((contact) => (
                  <li key={contact.id}>
                    <button
                      type="button"
                      onClick={() => handleSelectContact(contact)}
                      className="send-to-contact-row"
                    >
                      <span className="send-to-contact-avatar" aria-hidden="true">
                        {getContactInitials(contact.name)}
                        <span className="send-to-contact-badge">
                          {renderContactBadge(contact)}
                        </span>
                      </span>
                      <span className="flex-1 min-w-0">
                        <span className="flex items-center gap-1.5 min-w-0">
                          <span className="text-[15px] font-semibold text-on-surface truncate">
                            {contact.name}
                          </span>
                          {contact.isFavorite && (
                            <Star
                              size={12}
                              className="text-primary fill-primary shrink-0"
                              aria-label="Favorite"
                            />
                          )}
                        </span>
                        <span className="block text-[12px] text-on-surface-variant truncate mt-0.5">
                          {formatContactSubtitle(contact)}
                        </span>
                      </span>
                      <ChevronRight
                        size={16}
                        className="text-on-surface-variant shrink-0"
                        aria-hidden="true"
                      />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="send-to-empty-contacts">
                <p className="text-[14px] font-medium text-on-surface">
                  {isSearchMode ? 'No matching contacts' : 'No recent contacts yet'}
                </p>
                <p className="text-[12px] text-on-surface-variant mt-1">
                  {isSearchMode
                    ? 'Enter a phone number, Lightning address, Bitcoin address, or invoice.'
                    : 'People you send to are saved here automatically.'}
                </p>
              </div>
            )}
          </div>
        </section>
      </PaymentPageLayout>

      <AddressBookPickerModal
        isOpen={showAddressBook}
        onClose={() => setShowAddressBook(false)}
        type="all"
        onSelect={(contact) => {
          setShowAddressBook(false);
          handleSelectContact(contact);
        }}
      />
    </>
  );
};
