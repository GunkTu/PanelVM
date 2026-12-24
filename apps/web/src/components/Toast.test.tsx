import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider, useToast } from './Toast';

function Trigger({ onUndo }: { onUndo: () => void }) {
  const toast = useToast();
  return (
    <button
      onClick={() =>
        toast.show('success', 'Dipindahkan ke Tempat Sampah.', {
          label: 'Urungkan',
          onClick: onUndo,
        })
      }
    >
      tampilkan
    </button>
  );
}

describe('Toast dengan aksi', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('tombol aksi memanggil handler lalu menutup toast', () => {
    const onUndo = vi.fn();
    render(
      <ToastProvider>
        <Trigger onUndo={onUndo} />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByText('tampilkan'));
    fireEvent.click(screen.getByRole('button', { name: 'Urungkan' }));
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Dipindahkan ke Tempat Sampah.')).toBeNull();
  });

  it('toast sukses beraksi bertahan lebih lama dari 5 detik, lalu hilang sendiri', () => {
    render(
      <ToastProvider>
        <Trigger onUndo={vi.fn()} />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByText('tampilkan'));
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(screen.queryByRole('button', { name: 'Urungkan' })).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(7000);
    });
    expect(screen.queryByRole('button', { name: 'Urungkan' })).toBeNull();
  });
});
