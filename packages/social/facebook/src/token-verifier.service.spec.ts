import 'reflect-metadata';
import { TokenVerifierService } from './token-verifier.service';
import { NAuthConfig, NAuthLogger, NAuthException, AuthErrorCode } from '@nauth-toolkit/core';
import { VerifiedFacebookTokenProfile } from './verified-token-profile.interface';

// Mock global fetch
global.fetch = jest.fn();

describe('TokenVerifierService (Facebook)', () => {
  let service: TokenVerifierService;
  let mockConfig: NAuthConfig;
  let mockLogger: NAuthLogger;

  beforeEach(() => {
    mockLogger = {
      log: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
    } as unknown as NAuthLogger;

    mockConfig = {
      jwt: {
        accessToken: { secret: 'test-secret', expiresIn: '15m' },
        refreshToken: { secret: 'test-refresh-secret', expiresIn: '7d' },
      },
      logger: mockLogger,
    } as unknown as NAuthConfig;

    service = new TokenVerifierService(mockConfig);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('verifyFacebookToken', () => {
    it('should verify valid Facebook access token', async () => {
      const debugData = {
        data: {
          is_valid: true,
          app_id: 'app-id',
        },
      };

      const profileData: VerifiedFacebookTokenProfile = {
        id: 'facebook-user-id',
        email: 'user@example.com',
        first_name: 'John',
        last_name: 'Doe',
        picture: { data: { url: 'https://example.com/photo.jpg' } },
      };

      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => debugData,
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => profileData,
        });

      const result = await service.verifyFacebookToken('access-token', 'app-id', 'app-secret');

      expect(result).toEqual(profileData);
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    it('should throw error when token is invalid', async () => {
      const debugData = {
        data: {
          is_valid: false,
        },
      };

      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => debugData,
      });

      try {
        await service.verifyFacebookToken('invalid-token', 'app-id', 'app-secret');
        fail('Should have thrown NAuthException');
      } catch (error) {
        expect(error).toBeInstanceOf(NAuthException);
        expect((error as NAuthException).code).toBe(AuthErrorCode.SOCIAL_TOKEN_INVALID);
      }
    });

    it('should throw error when token belongs to different app', async () => {
      const debugData = {
        data: {
          is_valid: true,
          app_id: 'different-app-id',
        },
      };

      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => debugData,
      });

      try {
        await service.verifyFacebookToken('access-token', 'app-id', 'app-secret');
        fail('Should have thrown NAuthException');
      } catch (error) {
        expect(error).toBeInstanceOf(NAuthException);
        expect((error as NAuthException).code).toBe(AuthErrorCode.SOCIAL_TOKEN_INVALID);
        expect((error as NAuthException).message).toContain('Token does not belong to this app');
      }
    });
  });

  describe('verifyFacebookToken - a token cannot add its own query parameters', () => {
    const okResponses = (profileId = 'facebook-user-id', debugUserId?: string): void => {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ data: { is_valid: true, app_id: 'app-id', user_id: debugUserId } }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ id: profileId, email: 'user@example.com' }),
        });
    };
    /** Query parameters the Graph API would see, keeping repeats. */
    const paramsOf = (callIndex: number): URLSearchParams =>
      new URL((global.fetch as jest.Mock).mock.calls[callIndex][0] as string).searchParams;

    it('sends a normal token unchanged', async () => {
      okResponses();

      await service.verifyFacebookToken('EAAB-token_123', 'app-id', 'app-secret');

      expect(paramsOf(0).getAll('input_token')).toEqual(['EAAB-token_123']);
      expect(paramsOf(0).getAll('access_token')).toEqual(['app-id|app-secret']);
      expect(paramsOf(1).getAll('access_token')).toEqual(['EAAB-token_123']);
      expect(paramsOf(1).get('fields')).toBe('id,email,first_name,last_name,picture');
    });

    it('keeps a smuggled input_token as part of the value instead of a second parameter', async () => {
      // The Graph API uses the LAST of a repeated parameter. Sent raw, this value made the app
      // check inspect TOKEN_A while the profile was read with TOKEN_B (another person's token
      // issued to another app), so their email was accepted as proven.
      const smuggled = 'TOKEN_B&input_token=TOKEN_A';
      okResponses();

      await service.verifyFacebookToken(smuggled, 'app-id', 'app-secret');

      // One input_token, one access_token per request, each the whole submitted string
      expect(paramsOf(0).getAll('input_token')).toEqual([smuggled]);
      expect(paramsOf(0).getAll('access_token')).toEqual(['app-id|app-secret']);
      expect(paramsOf(1).getAll('access_token')).toEqual([smuggled]);
      expect(paramsOf(1).has('input_token')).toBe(false);
      // And nothing unencoded on the wire
      for (const [url] of (global.fetch as jest.Mock).mock.calls) {
        expect(url).not.toContain('&input_token=TOKEN_A');
      }
    });

    it('keeps a smuggled access_token as part of the value instead of a second parameter', async () => {
      const smuggled = 'TOKEN_A&access_token=TOKEN_B';
      okResponses();

      await service.verifyFacebookToken(smuggled, 'app-id', 'app-secret');

      expect(paramsOf(0).getAll('access_token')).toEqual(['app-id|app-secret']);
      expect(paramsOf(1).getAll('access_token')).toEqual([smuggled]);
    });

    it('rejects a profile that belongs to a different user than the inspected token', async () => {
      okResponses('victim-user-id', 'attacker-user-id');

      await expect(service.verifyFacebookToken('access-token', 'app-id', 'app-secret')).rejects.toMatchObject({
        code: AuthErrorCode.SOCIAL_TOKEN_INVALID,
      });
    });

    it('accepts a profile that matches the inspected token', async () => {
      okResponses('facebook-user-id', 'facebook-user-id');

      await expect(service.verifyFacebookToken('access-token', 'app-id', 'app-secret')).resolves.toMatchObject({
        id: 'facebook-user-id',
      });
    });
  });

  describe('verifyFacebookIdToken', () => {
    it('should verify valid Facebook ID token (Limited Login)', async () => {
      const mockJose = {
        createRemoteJWKSet: jest.fn().mockReturnValue('jwks'),
        jwtVerify: jest.fn().mockResolvedValue({
          payload: {
            sub: 'facebook-user-sub',
            email: 'user@example.com',
            given_name: 'John',
            family_name: 'Doe',
            picture: 'https://example.com/photo.jpg',
          },
        }),
      };

      service = new TokenVerifierService(mockConfig, async () => mockJose as unknown as typeof import('jose'));

      const result = await service.verifyFacebookIdToken('header.payload.signature', 'app-id');

      expect(result.sub).toBe('facebook-user-sub');
      expect(result.email).toBe('user@example.com');
      expect(mockJose.jwtVerify).toHaveBeenCalledTimes(1);
    });

    it('should throw when sub is missing', async () => {
      const mockJose = {
        createRemoteJWKSet: jest.fn().mockReturnValue('jwks'),
        jwtVerify: jest.fn().mockResolvedValue({
          payload: {
            email: 'user@example.com',
          },
        }),
      };

      service = new TokenVerifierService(mockConfig, async () => mockJose as unknown as typeof import('jose'));

      await expect(service.verifyFacebookIdToken('header.payload.signature', 'app-id')).rejects.toBeInstanceOf(
        NAuthException,
      );
    });
  });
});
