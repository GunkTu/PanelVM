import type { AnchorHTMLAttributes, ReactNode } from 'react';
import { Link, type LinkProps } from 'react-router-dom';
import { buttonClasses, type Size, type Variant } from './Button';

type Look = {
  variant?: Variant;
  size?: Size;
  icon?: ReactNode;
};

/** Tautan internal (react-router) yang tampil seperti tombol. */
export function ButtonLink({
  variant = 'ghost',
  size = 'md',
  icon,
  className = '',
  children,
  ...rest
}: LinkProps & Look) {
  return (
    <Link className={buttonClasses(variant, size, `${className}`)} {...rest}>
      {icon && (
        <span aria-hidden="true" className="inline-flex [&>svg]:h-4 [&>svg]:w-4">
          {icon}
        </span>
      )}
      {children}
    </Link>
  );
}

/** Tautan biasa (<a>, mis. unduhan) yang tampil seperti tombol. */
export function ButtonAnchor({
  variant = 'ghost',
  size = 'md',
  icon,
  className = '',
  children,
  ...rest
}: AnchorHTMLAttributes<HTMLAnchorElement> & Look) {
  return (
    <a className={buttonClasses(variant, size, `${className}`)} {...rest}>
      {icon && (
        <span aria-hidden="true" className="inline-flex [&>svg]:h-4 [&>svg]:w-4">
          {icon}
        </span>
      )}
      {children}
    </a>
  );
}
