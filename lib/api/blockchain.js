import * as bip39 from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { AbiCoder } from "ethers";
import tronweb from "tronweb";
import CacheLru from "#core/cache/lru";

const BLOCKCHAIN_PROVIDERS = {
        "trongrid": {
            "apiKeyHeader": "tron-pro-api-key",
        },
    },
    BLOCKCHAINS = {
        "tron": {
            "name": "tron",
            "coinType": 195,
            "usdtContract": "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
            "usddContract": "TXDk8mbtRbXeYuMNS83CfKPaYYT8XWv9Hz",
            "providers": {
                "trongrid": {
                    "id": "trongrid",
                    "url": "https://api.trongrid.io",
                },
            },
        },
        "tron/nile": {
            "name": "tron/nile",
            "coinType": 195,
            "usdtContract": "TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf",
            "usddContract": "TYQF9cAeJ3Faq8QXpHxTcFco72DRCQbgFt",
            "providers": {
                "trongrid": {
                    "id": "trongrid",
                    "url": "https://nile.trongrid.io",
                },
            },
        },
        "tron/shasta": {
            "name": "tron/shasta",
            "coinType": 195,
            "usdtContract": null,
            "usddContract": null,
            "providers": {
                "trongrid": {
                    "id": "trongrid",
                    "url": "https://api.shasta.trongrid",
                },
            },
        },
    },
    CONTRACT_METHODS = {
        "transfer": [
            {
                "name": "toAddress",
                "type": "address",
            },
            {
                "name": "amount",
                "type": "uint256",
            },
        ],
    },
    METHOD_SIGNATURES = {};

for ( const name in CONTRACT_METHODS ) {
    const params = CONTRACT_METHODS[ name ],
        signature = tronweb.utils.crypto.sha3( `${ name }(${ params.map( param => param.type ).join( "," ) })` ).slice( 2, 10 ),
        names = params.map( param => param.name ),
        types = params.map( param => param.type );

    METHOD_SIGNATURES[ signature ] = {
        name,
        names,
        types,
    };
}

export default class Blockchain {
    #blockchain;
    #provider;
    #providerApiKey;
    #mnemonic;
    #password;
    #api;
    #cache = new CacheLru( { "maxSize": 1024 } );

    constructor ( { blockchain, provider, providerApiKey, mnemonic, password } ) {
        this.#blockchain = BLOCKCHAINS[ blockchain ];
        if ( !this.#blockchain ) throw new Error( "Blockchain is not supported" );

        this.#provider = this.#blockchain.providers[ provider ];
        if ( !this.#provider ) throw new Error( "Blockchain provider is not supported" );

        this.#providerApiKey = providerApiKey;
        this.#mnemonic = mnemonic;
        this.#password = password;

        this.#api = this.#createApi();
    }

    // static
    static generateMnemonic () {
        return bip39.generateMnemonic( wordlist, 256 );
    }

    static async mnemonicToSeed ( mnemonic, { password } = {} ) {
        return bip39.mnemonicToSeed( mnemonic, password );
    }

    // public
    createAddress ( accountId, change, addressId ) {
        return {
            ...this.#createAddress( `m/44'/${ this.#blockchain.coinType }'/${ accountId }'/${ change
                ? 1
                : 0 }/${ addressId }` ),
            "privateKey": undefined,
        };
    }

    async getTransactions ( blockNumber ) {
        return this.#api.trx.getBlockRange( blockNumber, blockNumber + 99 );
    }

    decodeTransaction ( transaction ) {
        const ret = transaction.ret?.[ 0 ];
        if ( ret?.contractRet !== "SUCCESS" ) return;

        const id = transaction.txID,
            date = Temporal.Instant.from( transaction.raw_data.timestamp ),
            contract = transaction.raw_data?.contract?.[ 0 ],
            type = contract.type,
            parameter = contract.parameter.value;

        if ( type === "TransferContract" ) {
            return {
                id,
                date,
                type,
                "fromAddress": tronweb.utils.address.fromHex( parameter.owner_address ),
                "toAddress": tronweb.utils.address.fromHex( parameter.to_address ),
                "amount": parameter.amount,
            };
        }
        else if ( type === "DelegateResourceContract" ) {

            // XXX
        }
        else if ( type === "TriggerSmartContract" ) {
            const signature = parameter.data.slice( 0, 8 ),
                method = METHOD_SIGNATURES[ signature ];

            if ( !method ) return;

            const coder = AbiCoder.defaultAbiCoder(),
                decodeTypes = method.types.map( type => {
                    return type === "address"
                        ? "uint256"
                        : type;
                } ),
                values = coder.decode( decodeTypes, "0x" + parameter.data.slice( 8 ) );

            return {
                id,
                date,
                type,
                "fromAddress": tronweb.utils.address.fromHex( parameter.owner_address ),
                "contractAddress": tronweb.utils.address.fromHex( parameter.contract_address ),
                "method": method.name,
                "params": Object.fromEntries(
                    values.map( ( value, i ) => {
                        if ( method.types[ i ] === "address" ) {
                            const hex = BigInt( value ).toString( 16 ).padStart( 40, "0" );

                            value = tronweb.utils.address.fromHex( "41" + hex );
                        }

                        return [ method.names[ i ], value ];
                    } )
                ),
            };
        }
    }

    // private
    #createApi ( { privateKey } = {} ) {
        return new tronweb.TronWeb( {
            "fullHost": this.#provider.url,
            "headers": BLOCKCHAIN_PROVIDERS[ this.#provider.id ].apiKeyHeader && this.#providerApiKey
                ? { [ BLOCKCHAIN_PROVIDERS[ this.#provider.id ].apiKeyHeader ]: this.#providerApiKey }
                : undefined,
            privateKey,
        } );
    }

    #createAddress ( address ) {
        const data = {
            "address": null,
            "bip44": null,
            "privateKey": null,
        };

        // address
        if ( this.#api.isAddress( address ) ) {
            data.address = address;
        }

        // bip44
        else if ( address.startsWith( "m/44'/195'/" ) ) {
            data.bip44 = address;

            address = this.#cache.get( data.bip44 );

            if ( address ) {
                data.privateKey = address.privateKey;
                data.address = address.address;
            }
            else {
                const account = this.#api.fromMnemonic( this.#mnemonic, data.bip44, this.#password );

                data.privateKey = account.privateKey;
                data.address = account.address;

                this.#cache.set( data.bip44, data );
            }
        }

        // private key
        else {
            data.address = this.#api.address.fromPrivateKey( address );
            data.privateKey = address;
        }

        return data;
    }
}
